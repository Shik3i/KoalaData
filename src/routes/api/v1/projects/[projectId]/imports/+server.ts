import type { RequestHandler } from './$types';
import { and, desc, eq, lt, or } from 'drizzle-orm';
import db from '$lib/server/db';
import { importBatches } from '$lib/server/db/schema';
import { assertProjectAccess } from '$lib/server/permissions';
import { getUserLimits } from '$lib/server/limits';
import { importCsvUpload, ImportServiceError } from '$lib/server/imports';
import { clientAddress } from '$lib/server/api/auth';
import { isoTime, serializeImportBatch } from '$lib/server/api/serialize';
import {
	apiError,
	apiFailure,
	apiInvalidRequest,
	apiJson,
	apiNotFound,
	apiPayloadTooLarge,
	apiUnauthorized
} from '$lib/server/api/http';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const MAX_FILENAME_LENGTH = 200;

interface ImportCursor {
	createdAt: number;
	id: string;
}

function encodeCursor(batch: { createdAt: number; id: string }): string {
	return Buffer.from(`${batch.createdAt}|${batch.id}`, 'utf8').toString('base64url');
}

function decodeCursor(value: string): ImportCursor | null {
	const decoded = Buffer.from(value, 'base64url').toString('utf8');
	const separator = decoded.indexOf('|');
	if (separator <= 0 || separator === decoded.length - 1) return null;
	const createdAt = Number(decoded.slice(0, separator));
	const id = decoded.slice(separator + 1);
	if (!Number.isInteger(createdAt) || createdAt <= 0 || id.length < 8 || id.length > 64) return null;
	return { createdAt, id };
}

/**
 * GET /api/v1/projects/{projectId}/imports?limit=&cursor=
 *
 * Import history for the project, newest first. Paging backwards uses the
 * opaque `next_cursor` value returned with each page.
 */
export const GET: RequestHandler = async ({ locals, params, url }) => {
	if (!locals.user || !locals.apiToken) return apiUnauthorized();

	let limit = DEFAULT_LIMIT;
	const rawLimit = url.searchParams.get('limit');
	if (rawLimit !== null && rawLimit !== '') {
		const parsed = Number(rawLimit);
		if (!Number.isInteger(parsed) || parsed < 1) return apiInvalidRequest('Query parameter "limit" must be a positive integer.');
		limit = Math.min(parsed, MAX_LIMIT);
	}
	let cursor: ImportCursor | null = null;
	const rawCursor = url.searchParams.get('cursor');
	if (rawCursor) {
		cursor = decodeCursor(rawCursor);
		if (!cursor) return apiInvalidRequest('Invalid cursor.');
	}

	try {
		const { project, membershipRole } = await assertProjectAccess(locals.user.id, params.projectId, 'viewer');
		const includeDiagnostics = membershipRole !== 'viewer';
		const conditions = [eq(importBatches.projectId, project.id)];
		if (cursor) {
			const olderThanCursor = or(
				lt(importBatches.createdAt, cursor.createdAt),
				and(eq(importBatches.createdAt, cursor.createdAt), lt(importBatches.id, cursor.id))
			);
			if (olderThanCursor) conditions.push(olderThanCursor);
		}
		const rows = await db
			.select()
			.from(importBatches)
			.where(and(...conditions))
			.orderBy(desc(importBatches.createdAt), desc(importBatches.id))
			.limit(limit + 1);
		const hasMore = rows.length > limit;
		const page = hasMore ? rows.slice(0, limit) : rows;
		const last = page[page.length - 1];
		return apiJson({
			imports: page.map((batch) => serializeImportBatch(batch, includeDiagnostics)),
			has_more: hasMore,
			next_cursor: hasMore && last ? encodeCursor(last) : null
		});
	} catch (error) {
		return apiFailure(error);
	}
};

/**
 * POST /api/v1/projects/{projectId}/imports?source={sourceId}&filename={name}
 *
 * Uploads one CSV as the raw request body (send it as text/csv, not as a form
 * upload) and imports it for the given data source. Recognized store exports
 * are imported immediately; everything else becomes a draft that must be
 * confirmed with an explicit column mapping.
 */
export const POST: RequestHandler = async (event) => {
	const { locals, params, url, request } = event;
	if (!locals.user || !locals.apiToken) return apiUnauthorized();

	const sourceId = url.searchParams.get('source')?.trim() || '';
	if (!sourceId) return apiInvalidRequest('Query parameter "source" is required.');
	// Count code points, not UTF-16 units, so a long name never splits a surrogate pair.
	const rawFilename = url.searchParams.get('filename')?.trim() || 'upload.csv';
	const filename = [...rawFilename].slice(0, MAX_FILENAME_LENGTH).join('') || 'upload.csv';

	const contentType = (request.headers.get('content-type') || '').toLowerCase();
	if (contentType.startsWith('multipart/form-data') || contentType === 'application/x-www-form-urlencoded') {
		return apiInvalidRequest('Send the CSV as the raw request body with Content-Type: text/csv.');
	}

	try {
		const { project } = await assertProjectAccess(locals.user.id, params.projectId, 'editor');
		const { limits } = await getUserLimits(locals.user.id);
		const declaredLength = Number(request.headers.get('content-length') || '0');
		if (Number.isFinite(declaredLength) && declaredLength > limits.maxCsvSizeBytes) {
			return apiPayloadTooLarge(`CSV file size exceeds the limit of ${limits.maxCsvSizeBytes / (1024 * 1024)}MB.`);
		}
		const buffer = Buffer.from(await request.arrayBuffer());
		if (buffer.length === 0) return apiInvalidRequest('The request body must contain the CSV file.');

		const outcome = await importCsvUpload(
			{ id: locals.user.id, username: locals.user.username, ip: clientAddress(event) },
			project.id,
			sourceId,
			filename,
			buffer
		);

		if (outcome.status === 'duplicate') {
			return apiJson({ status: 'duplicate' }, 200);
		}
		if (outcome.status === 'needs_mapping') {
			return apiJson(
				{
					status: 'needs_mapping',
					draft_id: outcome.draftId,
					row_count: outcome.rowCount,
					headers: outcome.headers,
					expires_at: isoTime(outcome.expiresAt),
					confirm: `/api/v1/projects/${project.id}/drafts/${outcome.draftId}/confirm`
				},
				201
			);
		}
		return apiJson(
			{
				status: 'imported',
				batch_id: outcome.batchId,
				row_count: outcome.rowCount,
				duplicate_count: outcome.duplicateCount,
				overlap_count: outcome.overlapCount,
				warning_count: outcome.warningCount,
				detected_importer: outcome.detectedImporter
			},
			201
		);
	} catch (error) {
		if (error instanceof ImportServiceError) {
			if (error.status === 404) return apiNotFound(error.message);
			if (error.status >= 500) return apiFailure(error);
			return apiError(error.status, 'invalid_request', error.message);
		}
		return apiFailure(error);
	}
};
