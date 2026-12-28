import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import db from './db';
import { importBatches, importDrafts, dataSources, metricObservations } from './db/schema';
import { and, eq, isNull } from 'drizzle-orm';
import { createImportDraft, confirmImportDraft, cleanupDraft, ImportValidationError } from './csv/pipeline';
import { parseCsv } from './csv/parser';
import { getAutomaticImport, type AutomaticImporter } from './csv/auto';
import { logAuditEvent } from './audit';
import { refreshPublicProjectStats } from './public-project-stats';

/**
 * Shared CSV import operations used by both the web upload action and the
 * /api/v1 endpoints, so auto-detection, duplicate skipping, audit logging, and
 * rollback semantics stay identical across both front ends.
 */

/** Error with an HTTP status the caller can map to a response. */
export class ImportServiceError extends Error {
	status: number;
	constructor(status: number, message: string) {
		super(message);
		this.name = 'ImportServiceError';
		this.status = status;
	}
}

/**
 * Classifies a pipeline failure: user-correctable problems stay a 400 with
 * their explanation, while database or file-system faults become a generic 500
 * whose details only go to the server log.
 */
export function toImportServiceError(error: unknown): ImportServiceError {
	if (error instanceof ImportServiceError) return error;
	if (error instanceof ImportValidationError) return new ImportServiceError(400, error.message);
	const name = error instanceof Error ? error.name : '';
	const message = error instanceof Error ? error.message : '';
	if (name === 'SqliteError' || message.startsWith('Import failed:')) {
		console.error('[CSV Pipeline] Import failed:', error);
		return new ImportServiceError(500, 'Import failed.');
	}
	if (message.startsWith('Failed to store original file')) {
		console.error('[CSV Pipeline] Storing the uploaded file failed:', error);
		return new ImportServiceError(500, 'Failed to store the uploaded file.');
	}
	return new ImportServiceError(400, message || 'Import failed.');
}

export interface ImportActor {
	id: string;
	username: string;
	ip: string;
}

export type CsvUploadOutcome =
	| {
			status: 'imported';
			batchId: string;
			rowCount: number;
			duplicateCount: number;
			overlapCount: number;
			warningCount: number;
			detectedImporter: AutomaticImporter | 'manual';
	  }
	| { status: 'duplicate' }
	| { status: 'needs_mapping'; draftId: string; rowCount: number; headers: string[]; expiresAt: number };

/**
 * Handles one uploaded CSV for a project source: skips an identical completed
 * import, imports automatically when the source exporter is recognized, and
 * otherwise stages a draft that requires an explicit column mapping.
 */
export async function importCsvUpload(
	actor: ImportActor,
	projectId: string,
	sourceId: string,
	originalFilename: string,
	buffer: Buffer
): Promise<CsvUploadOutcome> {
	const source = await db
		.select({ id: dataSources.id, sourceType: dataSources.sourceType })
		.from(dataSources)
		.where(and(eq(dataSources.id, sourceId), eq(dataSources.projectId, projectId)))
		.limit(1);
	if (source.length === 0) {
		throw new ImportServiceError(400, 'The selected data source does not belong to this project.');
	}

	const checksum = crypto.createHash('sha256').update(buffer).digest('hex');
	const existingBatch = await db
		.select({ id: importBatches.id })
		.from(importBatches)
		.where(
			and(
				eq(importBatches.projectId, projectId),
				eq(importBatches.sourceId, sourceId),
				eq(importBatches.checksum, checksum),
				eq(importBatches.status, 'completed'),
				isNull(importBatches.revertedAt)
			)
		)
		.limit(1);
	if (existingBatch.length > 0) {
		return { status: 'duplicate' };
	}

	const parsed = parseCsv(buffer);
	const automaticImport = getAutomaticImport(source[0].sourceType, originalFilename, parsed);

	if (automaticImport) {
		try {
			const draftId = await createImportDraft(actor.id, projectId, sourceId, originalFilename, buffer);
			const result = await confirmImportDraft(
				actor.id,
				actor.username,
				projectId,
				draftId,
				automaticImport.mappingConfig,
				actor.ip,
				automaticImport.detectedImporter
			);
			return {
				status: 'imported',
				batchId: result.batchId,
				rowCount: result.rowCount,
				duplicateCount: result.duplicateCount,
				overlapCount: result.overlapCount,
				warningCount: result.warningCount,
				detectedImporter: automaticImport.detectedImporter
			};
		} catch (error) {
			throw toImportServiceError(error);
		}
	}

	const draftId = await createImportDraft(actor.id, projectId, sourceId, originalFilename, buffer);
	const draftRow = await db
		.select({ expiresAt: importDrafts.expiresAt })
		.from(importDrafts)
		.where(eq(importDrafts.id, draftId))
		.limit(1);
	return {
		status: 'needs_mapping',
		draftId,
		rowCount: parsed.rows.length,
		headers: parsed.headers,
		expiresAt: draftRow[0]?.expiresAt ?? Math.floor(Date.now() / 1000)
	};
}

/** Confirms a pending draft with an explicit mapping (manual import path). */
export async function confirmCsvDraft(
	actor: ImportActor,
	projectId: string,
	draftId: string,
	mappingConfig: Parameters<typeof confirmImportDraft>[4]
) {
	try {
		return await confirmImportDraft(actor.id, actor.username, projectId, draftId, mappingConfig, actor.ip);
	} catch (error) {
		throw toImportServiceError(error);
	}
}

/** Discards a pending draft and its temporary file for one project. */
export async function discardCsvDraft(projectId: string, userId: string, draftId: string): Promise<boolean> {
	const draft = await db
		.select({ id: importDrafts.id })
		.from(importDrafts)
		.where(and(eq(importDrafts.id, draftId), eq(importDrafts.projectId, projectId), eq(importDrafts.userId, userId)))
		.limit(1);
	if (draft.length === 0) return false;
	await cleanupDraft(draftId);
	return true;
}

export interface RollbackResult {
	rawFileDeleted: boolean;
}

/**
 * Reverts a completed import batch: marks it reverted, deletes its observations,
 * removes the stored raw CSV, and refreshes public stats. Owner/admin only —
 * callers enforce that before invoking this.
 */
export async function rollbackImportBatch(
	actor: ImportActor,
	projectId: string,
	batchId: string
): Promise<RollbackResult> {
	const batchRecord = await db
		.select()
		.from(importBatches)
		.where(
			and(
				eq(importBatches.id, batchId),
				eq(importBatches.projectId, projectId),
				eq(importBatches.status, 'completed'),
				isNull(importBatches.revertedAt)
			)
		)
		.limit(1);
	if (batchRecord.length === 0) {
		throw new ImportServiceError(404, 'Active import batch not found.');
	}

	const batch = batchRecord[0];
	const nowTime = Math.floor(Date.now() / 1000);
	let rawFileDeleted = !batch.storedFilename;

	db.transaction((tx) => {
		const updateResult = tx
			.update(importBatches)
			.set({
				revertedAt: nowTime,
				revertedBy: actor.id,
				status: 'reverted'
			})
			.where(
				and(
					eq(importBatches.id, batchId),
					eq(importBatches.projectId, projectId),
					eq(importBatches.status, 'completed'),
					isNull(importBatches.revertedAt)
				)
			)
			.run();
		if (updateResult.changes === 0) throw new ImportServiceError(404, 'Import batch was already reverted.');
		tx.delete(metricObservations).where(eq(metricObservations.importBatchId, batchId)).run();
	});

	if (batch.storedFilename && path.basename(batch.storedFilename) === batch.storedFilename) {
		const dataDir = process.env.DATA_DIRECTORY || './data';
		const filePath = path.join(dataDir, 'uploads', batch.storedFilename);
		try {
			if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
			await db.update(importBatches).set({ rawFileDeletedAt: nowTime }).where(eq(importBatches.id, batchId));
			rawFileDeleted = true;
		} catch (fsErr) {
			console.error('[Rollback] Failed to delete physical CSV file:', fsErr);
		}
	}

	await logAuditEvent(actor.id, actor.username, 'rollback_import_batch', 'import_batch', batchId, {}, actor.ip);
	try {
		await refreshPublicProjectStats([projectId]);
	} catch (refreshError) {
		console.error('[Public Stats] Rollback refresh failed:', refreshError);
	}

	return { rawFileDeleted };
}
