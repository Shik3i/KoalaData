import type { RequestHandler } from './$types';
import { apiJson, apiUnauthorized } from '$lib/server/api/http';

/** GET /api/v1/me — the key owner, the key metadata, and the server time. */
export const GET: RequestHandler = ({ locals }) => {
	if (!locals.user || !locals.apiToken) return apiUnauthorized();
	return apiJson({
		user: {
			id: locals.user.id,
			username: locals.user.username,
			role: locals.user.role,
			status: locals.user.status
		},
		token: {
			id: locals.apiToken.id,
			name: locals.apiToken.name,
			prefix: locals.apiToken.prefix
		},
		server_time: new Date().toISOString()
	});
};
