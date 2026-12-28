import type { RequestHandler } from './$types';
import { assertProjectAccess } from '$lib/server/permissions';
import { discardCsvDraft } from '$lib/server/imports';
import { apiFailure, apiJson, apiNotFound, apiUnauthorized } from '$lib/server/api/http';

/**
 * DELETE /api/v1/projects/{projectId}/drafts/{draftId}
 *
 * Discards a pending import draft and its temporary file. Only the draft's
 * uploader can discard it; other drafts answer 404.
 */
export const DELETE: RequestHandler = async ({ locals, params }) => {
	if (!locals.user || !locals.apiToken) return apiUnauthorized();
	try {
		const { project } = await assertProjectAccess(locals.user.id, params.projectId, 'editor');
		const discarded = await discardCsvDraft(project.id, locals.user.id, params.draftId);
		if (!discarded) return apiNotFound('Import draft not found or expired.');
		return apiJson({ status: 'discarded', draft_id: params.draftId });
	} catch (error) {
		return apiFailure(error);
	}
};
