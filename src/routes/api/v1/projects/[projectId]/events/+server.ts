import type { RequestHandler } from './$types';
import { and, asc, eq } from 'drizzle-orm';
import db from '$lib/server/db';
import { projectEvents } from '$lib/server/db/schema';
import { assertProjectAccess } from '$lib/server/permissions';
import { apiFailure, apiJson, apiUnauthorized } from '$lib/server/api/http';
import { isoTime } from '$lib/server/api/serialize';

/**
 * GET /api/v1/projects/{projectId}/events — dated milestones and incidents of
 * the project. Non-member viewers of public projects only see published events;
 * owners, editors, and admins see drafts too.
 */
export const GET: RequestHandler = async ({ locals, params }) => {
	if (!locals.user || !locals.apiToken) return apiUnauthorized();
	try {
		const { project, membershipRole } = await assertProjectAccess(locals.user.id, params.projectId, 'viewer');
		const conditions = [eq(projectEvents.projectId, project.id)];
		if (membershipRole === 'viewer') conditions.push(eq(projectEvents.isPublished, 1));
		const rows = await db
			.select()
			.from(projectEvents)
			.where(and(...conditions))
			.orderBy(asc(projectEvents.date), asc(projectEvents.createdAt));
		return apiJson({
			events: rows.map((row) => ({
				id: row.id,
				date: row.date,
				title: row.title,
				description: row.description,
				category: row.category,
				icon: row.icon,
				is_published: Boolean(row.isPublished),
				created_at: isoTime(row.createdAt),
				updated_at: isoTime(row.updatedAt)
			}))
		});
	} catch (error) {
		return apiFailure(error);
	}
};
