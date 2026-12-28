import type { RequestHandler } from './$types';
import { and, eq } from 'drizzle-orm';
import db from '$lib/server/db';
import { importBatches } from '$lib/server/db/schema';
import { assertProjectAccess } from '$lib/server/permissions';
import { apiFailure, apiJson, apiNotFound, apiUnauthorized } from '$lib/server/api/http';
import { serializeImportBatch } from '$lib/server/api/serialize';

function parseJsonObject(value: string): Record<string, unknown> | null {
	try {
		const parsed = JSON.parse(value);
		return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

/** GET /api/v1/projects/{projectId}/imports/{batchId} — one import batch with its mapping. */
export const GET: RequestHandler = async ({ locals, params }) => {
	if (!locals.user || !locals.apiToken) return apiUnauthorized();
	try {
		const { project, membershipRole } = await assertProjectAccess(locals.user.id, params.projectId, 'viewer');
		const rows = await db
			.select()
			.from(importBatches)
			.where(and(eq(importBatches.id, params.batchId), eq(importBatches.projectId, project.id)))
			.limit(1);
		if (rows.length === 0) return apiNotFound('Import batch not found.');
		const batch = rows[0];
		return apiJson({
			import: {
				...serializeImportBatch(batch, membershipRole !== 'viewer'),
				mapping_config: parseJsonObject(batch.mappingConfig)
			}
		});
	} catch (error) {
		return apiFailure(error);
	}
};
