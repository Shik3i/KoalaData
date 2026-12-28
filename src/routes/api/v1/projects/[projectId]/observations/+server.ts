import type { RequestHandler } from './$types';
import { and, eq } from 'drizzle-orm';
import db from '$lib/server/db';
import { dataSources, metricDefinitions } from '$lib/server/db/schema';
import { assertProjectAccess } from '$lib/server/permissions';
import { getEffectiveObservations } from '$lib/server/observations';
import {
	apiFailure,
	apiInvalidRequest,
	apiJson,
	apiNotFound,
	apiUnauthorized
} from '$lib/server/api/http';
import { serializeMetric } from '$lib/server/api/serialize';

function isIsoDate(value: string): boolean {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
	const parsed = new Date(`${value}T00:00:00Z`);
	return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/**
 * GET /api/v1/projects/{projectId}/observations?metric={id}&from=&to=
 *
 * Returns the effective (conflict-resolved) observations of one metric
 * definition that belongs to the project. `from` and `to` are inclusive
 * YYYY-MM-DD bounds.
 */
export const GET: RequestHandler = async ({ locals, params, url }) => {
	if (!locals.user || !locals.apiToken) return apiUnauthorized();
	const metricId = url.searchParams.get('metric')?.trim() || '';
	if (!metricId) return apiInvalidRequest('Query parameter "metric" is required.');
	const from = url.searchParams.get('from')?.trim() || undefined;
	const to = url.searchParams.get('to')?.trim() || undefined;
	if (from && !isIsoDate(from)) return apiInvalidRequest('Query parameter "from" must be YYYY-MM-DD.');
	if (to && !isIsoDate(to)) return apiInvalidRequest('Query parameter "to" must be YYYY-MM-DD.');
	if (from && to && from > to) return apiInvalidRequest('Query parameter "from" must not be after "to".');

	try {
		const { project } = await assertProjectAccess(locals.user.id, params.projectId, 'viewer');
		const rows = await db
			.select({ metric: metricDefinitions })
			.from(metricDefinitions)
			.innerJoin(dataSources, eq(metricDefinitions.sourceId, dataSources.id))
			.where(and(eq(metricDefinitions.id, metricId), eq(dataSources.projectId, project.id)))
			.limit(1);
		if (rows.length === 0) return apiNotFound('Metric not found.');
		const metric = rows[0].metric;

		const series = await getEffectiveObservations(metric.sourceId, metricId, from, to);
		return apiJson({
			metric: serializeMetric(metric),
			from: from ?? null,
			to: to ?? null,
			observations: series.map((observation) => {
				let dimensions: Record<string, string> = {};
				try {
					dimensions = JSON.parse(observation.dimensions) ?? {};
				} catch {
					dimensions = {};
				}
				return { date: observation.date, value: observation.value, dimensions };
			})
		});
	} catch (error) {
		return apiFailure(error);
	}
};
