import type { RequestHandler } from './$types';
import { apiFailure, apiJson, apiUnauthorized } from '$lib/server/api/http';
import { listAccessibleProjects, serializeProjectSummary } from '$lib/server/api/serialize';

/** GET /api/v1/projects — every project the key owner can access. */
export const GET: RequestHandler = async ({ locals }) => {
	if (!locals.user || !locals.apiToken) return apiUnauthorized();
	try {
		const accessible = await listAccessibleProjects(locals.user);
		return apiJson({
			projects: accessible.map(({ project, role }) => serializeProjectSummary(project, role))
		});
	} catch (error) {
		return apiFailure(error);
	}
};
