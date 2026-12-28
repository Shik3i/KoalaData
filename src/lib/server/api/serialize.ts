import { and, asc, count, eq, inArray, isNull, max, min, ne, or } from 'drizzle-orm';
import db from '../db';
import {
	projects,
	projectMembers,
	dataSources,
	metricDefinitions,
	metricObservations,
	importBatches,
	type projects as projectsTable,
	type dataSources as dataSourcesTable,
	type metricDefinitions as metricDefinitionsTable,
	type importBatches as importBatchesTable
} from '../db/schema';
import type { ApiUser } from './auth';

/**
 * Read helpers shared by the /api/v1 handlers: access-scoped project listing
 * and stable JSON serializers for projects, sources, metrics, and import
 * batches. Database timestamps are unix seconds; the API renders ISO 8601 UTC.
 */

export type ProjectRow = typeof projectsTable.$inferSelect;
export type SourceRow = typeof dataSourcesTable.$inferSelect;
export type MetricRow = typeof metricDefinitionsTable.$inferSelect;
export type ImportBatchRow = typeof importBatchesTable.$inferSelect;

/** Renders a unix-second timestamp as ISO 8601 UTC (or null). */
export function isoTime(seconds: number | null | undefined): string | null {
	if (seconds === null || seconds === undefined) return null;
	return new Date(seconds * 1000).toISOString();
}

export interface AccessibleProject {
	project: ProjectRow;
	role: 'owner' | 'editor' | 'admin';
}

/**
 * Lists every project the user can access, mirroring assertProjectAccess:
 * deleted and banned projects are never returned, and hidden/private projects
 * only appear for their owner, editors, and admins.
 */
export async function listAccessibleProjects(user: ApiUser): Promise<AccessibleProject[]> {
	const isAdmin = user.role === 'admin';
	let rows: ProjectRow[];

	if (isAdmin) {
		rows = await db
			.select()
			.from(projects)
			.where(and(isNull(projects.deletedAt), ne(projects.moderationStatus, 'banned')))
			.orderBy(asc(projects.name));
	} else {
		const memberships = await db
			.select({ projectId: projectMembers.projectId })
			.from(projectMembers)
			.where(eq(projectMembers.userId, user.id));
		const memberIds = memberships.map((membership) => membership.projectId);
		const accessCondition =
			memberIds.length > 0 ? or(eq(projects.ownerId, user.id), inArray(projects.id, memberIds)) : eq(projects.ownerId, user.id);
		rows = await db
			.select()
			.from(projects)
			.where(and(accessCondition, isNull(projects.deletedAt), ne(projects.moderationStatus, 'banned')))
			.orderBy(asc(projects.name));
	}

	return rows.map((project) => ({
		project,
		role: isAdmin ? 'admin' : project.ownerId === user.id ? 'owner' : 'editor'
	}));
}

export function serializeProject(project: ProjectRow, role: AccessibleProject['role'] | 'viewer') {
	return {
		id: project.id,
		slug: project.slug,
		name: project.name,
		short_description: project.shortDescription,
		full_description: project.fullDescription,
		website_url: project.websiteUrl,
		repository_url: project.repositoryUrl,
		store_url: project.storeUrl,
		category: project.category,
		pricing_model: project.pricingModel,
		is_open_source: Boolean(project.isOpenSource),
		visibility: project.visibility,
		moderation_status: project.moderationStatus,
		verification_status: project.verificationStatus,
		leaderboard_status: project.leaderboardStatus,
		role,
		created_at: isoTime(project.createdAt),
		updated_at: isoTime(project.updatedAt)
	};
}

export function serializeProjectSummary(project: ProjectRow, role: AccessibleProject['role']) {
	return {
		id: project.id,
		slug: project.slug,
		name: project.name,
		category: project.category,
		visibility: project.visibility,
		moderation_status: project.moderationStatus,
		role,
		created_at: isoTime(project.createdAt),
		updated_at: isoTime(project.updatedAt)
	};
}

export function serializeSource(source: SourceRow) {
	return {
		id: source.id,
		name: source.name,
		source_type: source.sourceType,
		external_url: source.externalUrl,
		granularity: source.granularity,
		created_at: isoTime(source.createdAt)
	};
}

export interface MetricStats {
	first_date: string | null;
	last_date: string | null;
	observation_count: number;
}

export const EMPTY_METRIC_STATS: MetricStats = { first_date: null, last_date: null, observation_count: 0 };

export function serializeMetric(metric: MetricRow, stats?: MetricStats) {
	return {
		id: metric.id,
		source_id: metric.sourceId,
		metric_type: metric.metricType,
		name: metric.name,
		unit: metric.unit,
		aggregation: metric.aggregation,
		is_cumulative: Boolean(metric.isCumulative),
		participates_in_leaderboard: Boolean(metric.participatesInLeaderboard),
		...(stats ? { first_date: stats.first_date, last_date: stats.last_date, observation_count: stats.observation_count } : {})
	};
}

/**
 * Summarizes the effective observation coverage per metric for the given
 * sources, counting only completed, non-reverted import batches.
 */
export async function metricStatsForSources(sourceIds: string[]): Promise<Map<string, MetricStats>> {
	const stats = new Map<string, MetricStats>();
	if (sourceIds.length === 0) return stats;
	const rows = await db
		.select({
			metricId: metricObservations.metricId,
			firstDate: min(metricObservations.date),
			lastDate: max(metricObservations.date),
			observationCount: count()
		})
		.from(metricObservations)
		.innerJoin(importBatches, eq(metricObservations.importBatchId, importBatches.id))
		.where(
			and(
				inArray(metricObservations.sourceId, sourceIds),
				eq(importBatches.status, 'completed'),
				isNull(importBatches.revertedAt)
			)
		)
		.groupBy(metricObservations.metricId);
	for (const row of rows) {
		stats.set(row.metricId, {
			first_date: row.firstDate,
			last_date: row.lastDate,
			observation_count: Number(row.observationCount)
		});
	}
	return stats;
}

export function serializeImportBatch(batch: ImportBatchRow, includeDiagnostics = false) {
	return {
		id: batch.id,
		project_id: batch.projectId,
		source_id: batch.sourceId,
		filename: batch.originalFilename,
		status: batch.status,
		row_count: batch.rowCount,
		warning_count: batch.warningCount,
		error_count: batch.errorCount,
		duplicate_count: batch.duplicateCount,
		overlap_count: batch.overlapCount,
		start_date: batch.startDate,
		end_date: batch.endDate,
		detected_importer: batch.detectedImporter,
		// Failure details can carry storage paths or database text, so only
		// project members see them; public viewers get the bare status.
		...(includeDiagnostics ? { error_message: batch.errorMessage } : {}),
		created_at: isoTime(batch.createdAt),
		completed_at: isoTime(batch.completedAt),
		reverted_at: isoTime(batch.revertedAt)
	};
}
