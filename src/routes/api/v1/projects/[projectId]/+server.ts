import type { RequestHandler } from './$types';
import { eq, inArray } from 'drizzle-orm';
import db from '$lib/server/db';
import { dataSources, metricDefinitions } from '$lib/server/db/schema';
import { assertProjectAccess } from '$lib/server/permissions';
import { apiFailure, apiJson, apiUnauthorized } from '$lib/server/api/http';
import {
	EMPTY_METRIC_STATS,
	metricStatsForSources,
	serializeMetric,
	serializeProject,
	serializeSource
} from '$lib/server/api/serialize';

/**
 * GET /api/v1/projects/{projectId} — project details plus its data sources and
 * metric definitions (with effective observation coverage per metric).
 */
export const GET: RequestHandler = async ({ locals, params }) => {
	if (!locals.user || !locals.apiToken) return apiUnauthorized();
	try {
		// Viewers (non-members of public projects) get 404 for private/hidden ones.
		const { project, membershipRole } = await assertProjectAccess(locals.user.id, params.projectId, 'viewer');
		const sources = await db.select().from(dataSources).where(eq(dataSources.projectId, project.id));
		const sourceIds = sources.map((source) => source.id);
		const metrics = sourceIds.length > 0
			? await db.select().from(metricDefinitions).where(inArray(metricDefinitions.sourceId, sourceIds))
			: [];
		const stats = await metricStatsForSources(sourceIds);
		return apiJson({
			project: serializeProject(project, membershipRole),
			sources: sources.map(serializeSource),
			metrics: metrics.map((metric) => serializeMetric(metric, stats.get(metric.id) ?? EMPTY_METRIC_STATS))
		});
	} catch (error) {
		return apiFailure(error);
	}
};
