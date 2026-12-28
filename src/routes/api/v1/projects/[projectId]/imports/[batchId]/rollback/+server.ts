import type { RequestHandler } from './$types';
import { assertProjectAccess } from '$lib/server/permissions';
import { rollbackImportBatch, ImportServiceError } from '$lib/server/imports';
import { clientAddress } from '$lib/server/api/auth';
import { apiFailure, apiJson, apiNotFound, apiUnauthorized } from '$lib/server/api/http';

/**
 * POST /api/v1/projects/{projectId}/imports/{batchId}/rollback
 *
 * Reverts a completed import batch: its observations are purged and the stored
 * raw CSV is removed. Owner/admin only. The batch record stays as history.
 */
export const POST: RequestHandler = async (event) => {
	const { locals, params } = event;
	if (!locals.user || !locals.apiToken) return apiUnauthorized();
	try {
		const { project } = await assertProjectAccess(locals.user.id, params.projectId, 'owner');
		const result = await rollbackImportBatch(
			{ id: locals.user.id, username: locals.user.username, ip: clientAddress(event) },
			project.id,
			params.batchId
		);
		return apiJson({ status: 'reverted', batch_id: params.batchId, raw_file_deleted: result.rawFileDeleted });
	} catch (error) {
		if (error instanceof ImportServiceError && error.status === 404) {
			return apiNotFound(error.message);
		}
		return apiFailure(error);
	}
};
