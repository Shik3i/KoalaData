import { db } from '$lib/server/db';
import { importBatches, dataSources, importDrafts } from '$lib/server/db/schema';
import { eq, and, desc, count } from 'drizzle-orm';
import { assertProjectAccess } from '$lib/server/permissions';
import { createImportDraft, confirmImportDraft, cleanupDraft, parseStoredFilename, getDraftFilePath } from '$lib/server/csv/pipeline';
import { parseCsv } from '$lib/server/csv/parser';
import { getAutomaticImport } from '$lib/server/csv/auto';
import { importCsvUpload, rollbackImportBatch, ImportServiceError } from '$lib/server/imports';
import { fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import fs from 'fs';

const HISTORY_PAGE_SIZE = 50;
const MAX_FILES_PER_UPLOAD = 20;

function buildUploadResultUrl(
	projectId: string,
	result: 'complete' | 'partial' | 'duplicate',
	counts: { imported: number; pending: number; skipped: number },
	error?: string
) {
	const params = new URLSearchParams({
		upload: result,
		imported: counts.imported.toString(),
		pending: counts.pending.toString(),
		skipped: counts.skipped.toString()
	});
	if (error) params.set('error', error);
	return `/app/projects/${projectId}/imports?${params.toString()}`;
}

export const load: PageServerLoad = async ({ parent, locals, url }) => {
	const { project, membershipRole } = await parent();
	if (!locals.user) throw redirect(302, '/login');
	const requestedPage = Number.parseInt(url.searchParams.get('historyPage') ?? '1', 10);
	const historyPage = Number.isFinite(requestedPage) && requestedPage > 0 ? requestedPage : 1;

	const [sources, history, historyCount, drafts] = await Promise.all([
		db.select().from(dataSources).where(eq(dataSources.projectId, project.id)),
		db.select().from(importBatches)
			.where(eq(importBatches.projectId, project.id))
			.orderBy(desc(importBatches.createdAt))
			.limit(HISTORY_PAGE_SIZE)
			.offset((historyPage - 1) * HISTORY_PAGE_SIZE),
		db.select({ value: count() }).from(importBatches).where(eq(importBatches.projectId, project.id)),
		db.select().from(importDrafts)
			.where(and(eq(importDrafts.projectId, project.id), eq(importDrafts.userId, locals.user.id)))
	]);

	return {
		sources,
		history,
		drafts: drafts.map((d) => ({
			id: d.id,
			originalFilename: parseStoredFilename(d.storedFilename).originalName,
			rowCount: d.rowCount,
			createdAt: d.createdAt
		})),
		historyPage,
		historyPages: Math.max(1, Math.ceil(historyCount[0].value / HISTORY_PAGE_SIZE)),
		membershipRole
	};
};

export const actions: Actions = {
	uploadCsv: async ({ request, params, locals, getClientAddress }) => {
		const projectId = params.id;
		if (!locals.user) return fail(401);

		// Must be Editor or Owner
		await assertProjectAccess(locals.user.id, projectId, 'editor');

		const data = await request.formData();
		const sourceId = data.get('sourceId')?.toString() || '';
		const files = (data.getAll('file') as File[]).filter((file) => file.size > 0);

		if (!sourceId) {
			return fail(400, { error: 'Please select a data source.' });
		}

		if (files.length === 0) {
			return fail(400, { error: 'Please upload at least one CSV file.' });
		}
		if (files.length > MAX_FILES_PER_UPLOAD) {
			return fail(400, { error: `Upload no more than ${MAX_FILES_PER_UPLOAD} CSV files at once.` });
		}
		const source = await db
			.select({ id: dataSources.id, sourceType: dataSources.sourceType })
			.from(dataSources)
			.where(and(eq(dataSources.id, sourceId), eq(dataSources.projectId, projectId)))
			.limit(1);
		if (source.length === 0) {
			return fail(400, { error: 'The selected data source does not belong to this project.' });
		}

		let autoImportedCount = 0;
		let manualCount = 0;
		let skippedCount = 0;
		let lastManualDraftId = '';
		const errors: string[] = [];

		let ip = '127.0.0.1';
		try { ip = getClientAddress() || '127.0.0.1'; } catch (e) {}

		for (const file of files) {
			try {
				const buffer = Buffer.from(await file.arrayBuffer());
				const outcome = await importCsvUpload(
					{ id: locals.user.id, username: locals.user.username, ip },
					projectId,
					sourceId,
					file.name,
					buffer
				);
				if (outcome.status === 'imported') {
					autoImportedCount++;
				} else if (outcome.status === 'duplicate') {
					skippedCount++;
				} else {
					lastManualDraftId = outcome.draftId;
					manualCount++;
				}
			} catch (e: any) {
				errors.push(`File "${file.name}" import failed: ${e.message}`);
			}
		}

		if (errors.length > 0) {
			const errorMessage = `Some files could not be processed: ${errors.join('; ')}`;
			if (autoImportedCount > 0 || manualCount > 0) {
				throw redirect(302, buildUploadResultUrl(
					projectId,
					'partial',
					{ imported: autoImportedCount, pending: manualCount, skipped: skippedCount },
					errorMessage
				));
			}
			return fail(400, { 
				error: errorMessage
			});
		}

		// Direct redirect to preview if exactly one file requires manual mapping and none auto-imported.
		if (manualCount === 1 && autoImportedCount === 0) {
			throw redirect(302, `/app/projects/${projectId}/imports/preview?draftId=${lastManualDraftId}`);
		}

		throw redirect(302, buildUploadResultUrl(
			projectId,
			autoImportedCount === 0 && manualCount === 0 && skippedCount > 0 ? 'duplicate' : 'complete',
			{ imported: autoImportedCount, pending: manualCount, skipped: skippedCount }
		));
	},

	confirmAllDrafts: async ({ params, locals, getClientAddress }) => {
		const projectId = params.id;
		if (!locals.user) return fail(401);
		await assertProjectAccess(locals.user.id, projectId, 'editor');

		let ip = '127.0.0.1';
		try { ip = getClientAddress() || '127.0.0.1'; } catch (e) {}

		const userDrafts = await db.select().from(importDrafts).where(
			and(eq(importDrafts.projectId, projectId), eq(importDrafts.userId, locals.user.id))
		);
		const projectSources = await db
			.select({ id: dataSources.id, sourceType: dataSources.sourceType })
			.from(dataSources)
			.where(eq(dataSources.projectId, projectId));
		const sourceTypes = new Map(projectSources.map((source) => [source.id, source.sourceType]));

		if (userDrafts.length === 0) {
			return fail(400, { error: 'No pending drafts to import.' });
		}

		const dataDir = process.env.DATA_DIRECTORY || './data';
		let importedCount = 0;
		let failedCount = 0;

		for (const draft of userDrafts) {
			try {
				const { originalName, fileId } = parseStoredFilename(draft.storedFilename);
				const draftFilePath = getDraftFilePath(dataDir, fileId);
				if (!fs.existsSync(draftFilePath)) {
					await cleanupDraft(draft.id);
					failedCount++;
					continue;
				}
				const buffer = fs.readFileSync(draftFilePath);
				const parsed = parseCsv(buffer);
				const sourceType = sourceTypes.get(draft.sourceId);
				const automaticImport = sourceType
					? getAutomaticImport(sourceType, originalName, parsed)
					: null;

				if (!automaticImport) {
					failedCount++;
					continue;
				}
				await confirmImportDraft(
					locals.user.id,
					locals.user.username,
					projectId,
					draft.id,
					automaticImport.mappingConfig,
					ip,
					automaticImport.detectedImporter
				);
				importedCount++;
			} catch (e) {
				failedCount++;
			}
		}

		throw redirect(302, `/app/projects/${projectId}/imports?success=${encodeURIComponent(`${importedCount} pending drafts auto-imported successfully.${failedCount > 0 ? ` ${failedCount} drafts require manual mapping.` : ''}`)}`);
	},

	rollbackBatch: async ({ request, params, locals, getClientAddress }) => {
		const projectId = params.id;
		if (!locals.user) return fail(401);
		const currentUser = locals.user;

		// Must be Owner or Admin to rollback imports
		await assertProjectAccess(currentUser.id, projectId, 'owner');

		const data = await request.formData();
		const batchId = data.get('batchId')?.toString() || '';

		if (!batchId) {
			return fail(400, { error: 'Import batch ID is required.' });
		}

		let ip = '127.0.0.1';
		try { ip = getClientAddress() || '127.0.0.1'; } catch (e) {}

		try {
			const { rawFileDeleted } = await rollbackImportBatch(
				{ id: currentUser.id, username: currentUser.username, ip },
				projectId,
				batchId
			);
			return {
				success: rawFileDeleted
					? 'Import batch rolled back successfully. Physical files and active database observations have been purged.'
					: 'Import batch rolled back. Its observations were purged, but the raw file could not be deleted and remains counted toward storage.'
			};
		} catch (e: any) {
			if (e instanceof ImportServiceError && e.status === 404) {
				return fail(404, { error: e.message });
			}
			return fail(400, { error: e.message || 'Rollback failed.' });
		}
	}
};
