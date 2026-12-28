import type { RequestHandler } from './$types';
import { assertProjectAccess } from '$lib/server/permissions';
import { confirmCsvDraft, ImportServiceError } from '$lib/server/imports';
import { parseImportMapping } from '$lib/server/api/import-mapping';
import { clientAddress } from '$lib/server/api/auth';
import { apiError, apiFailure, apiInvalidRequest, apiJson, apiNotFound, apiPayloadTooLarge, apiUnauthorized } from '$lib/server/api/http';

const MAX_MAPPING_BODY_BYTES = 256 * 1024;

/**
 * POST /api/v1/projects/{projectId}/drafts/{draftId}/confirm
 *
 * Confirms a pending draft with an explicit JSON column mapping:
 * {
 *   "date_column": "Date",
 *   "date_format": "YYYY-MM-DD",
 *   "metrics": [{ "column": "Users", "metric_type": "active_users", "name": "Active Users",
 *                 "unit": "count", "aggregation": "latest", "is_cumulative": false,
 *                 "dimensions": { "version": "1.0.0" } }]
 * }
 */
export const POST: RequestHandler = async (event) => {
	const { locals, params, request } = event;
	if (!locals.user || !locals.apiToken) return apiUnauthorized();
	const declaredLength = Number(request.headers.get('content-length') || '0');
	if (Number.isFinite(declaredLength) && declaredLength > MAX_MAPPING_BODY_BYTES) {
		return apiPayloadTooLarge('The mapping request body must be at most 256KB.');
	}

	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return apiInvalidRequest('The request body must be valid JSON.');
	}
	const parsed = parseImportMapping(body);
	if (!parsed.ok) return apiInvalidRequest(parsed.error);

	try {
		const { project } = await assertProjectAccess(locals.user.id, params.projectId, 'editor');
		const result = await confirmCsvDraft(
			{ id: locals.user.id, username: locals.user.username, ip: clientAddress(event) },
			project.id,
			params.draftId,
			parsed.mapping
		);
		return apiJson(
			{
				status: 'imported',
				batch_id: result.batchId,
				row_count: result.rowCount,
				duplicate_count: result.duplicateCount,
				overlap_count: result.overlapCount,
				warning_count: result.warningCount
			},
			201
		);
	} catch (error) {
		if (error instanceof ImportServiceError) {
			if (error.status === 404 || /not found/i.test(error.message)) return apiNotFound('Import draft not found or expired.');
			if (error.status >= 500) return apiFailure(error);
			return apiError(error.status, 'invalid_request', error.message);
		}
		return apiFailure(error);
	}
};
