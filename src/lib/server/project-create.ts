import { and, count, eq, isNull } from 'drizzle-orm';
import db from './db';
import { dataSources, projects, projectSlugRedirects } from './db/schema';
import { isSqliteUniqueConstraint } from './db/errors';
import { getUserLimits } from './limits';
import { logAuditEvent } from './audit';
import { generateUniqueSlug, slugify } from './slugs';
import { normalizeChromeStoreUrl, normalizeOptionalHttpsUrl } from './urls';
import { isPricingModel } from '$lib/project-classification';

/**
 * Project creation shared by the web form (/app/projects/new) and the JSON API
 * (POST /api/v1/projects). Both entry points validate identically, apply the
 * owner's project limit inside the insert transaction, create the initial
 * Chrome Web Store source when a store URL is present, and write the same
 * create_project audit event.
 */

export const PROJECT_CATEGORIES = [
	'productivity',
	'entertainment',
	'developer-tools',
	'accessibility',
	'privacy',
	'social',
	'shopping',
	'education',
	'other'
] as const;
export type ProjectCategory = (typeof PROJECT_CATEGORIES)[number];

export const PROJECT_VISIBILITIES = ['public', 'unlisted', 'private'] as const;
export type ProjectVisibility = (typeof PROJECT_VISIBILITIES)[number];

export interface RawProjectFields {
	name: string;
	shortDescription: string;
	fullDescription: string;
	websiteUrl: string;
	repositoryUrl: string;
	storeUrl: string;
	category: string;
	pricingModel: string;
	isOpenSource: boolean;
	visibility: string;
}

export interface ProjectCreateInput {
	name: string;
	shortDescription: string;
	fullDescription: string;
	websiteUrl: string | null;
	repositoryUrl: string | null;
	storeUrl: string | null;
	category: ProjectCategory;
	pricingModel: 'free' | 'freemium' | 'paid';
	isOpenSource: boolean;
	visibility: ProjectVisibility;
}

export type ProjectValidation = { ok: true; input: ProjectCreateInput } | { ok: false; message: string };

/** Validates and normalizes raw project fields; the returned messages match the web form. */
export function validateProjectFields(raw: RawProjectFields): ProjectValidation {
	const name = raw.name.trim();
	const shortDescription = raw.shortDescription.trim();
	const fullDescription = raw.fullDescription.trim();

	let websiteUrl: string | null;
	let repositoryUrl: string | null;
	let storeUrl: string | null;
	try {
		websiteUrl = normalizeOptionalHttpsUrl(raw.websiteUrl, 'Website URL');
		repositoryUrl = normalizeOptionalHttpsUrl(raw.repositoryUrl, 'Repository URL');
		storeUrl = normalizeChromeStoreUrl(raw.storeUrl);
	} catch (error) {
		return { ok: false, message: error instanceof Error ? error.message : 'Invalid external URL.' };
	}

	if (!name || name.length < 3 || name.length > 100) {
		return { ok: false, message: 'Project name must be between 3 and 100 characters.' };
	}
	if (!shortDescription || shortDescription.length < 5 || shortDescription.length > 200) {
		return { ok: false, message: 'Short description must be between 5 and 200 characters.' };
	}
	if (fullDescription.length > 2000) {
		return { ok: false, message: 'Full description cannot exceed 2000 characters.' };
	}
	if (!(PROJECT_CATEGORIES as readonly string[]).includes(raw.category)) {
		return { ok: false, message: 'Invalid project category.' };
	}
	if (!isPricingModel(raw.pricingModel)) {
		return { ok: false, message: 'Select whether the extension is free, freemium, or paid.' };
	}
	if (raw.isOpenSource && !repositoryUrl) {
		return { ok: false, message: 'Add a public repository URL before marking the extension as open source.' };
	}
	if (!(PROJECT_VISIBILITIES as readonly string[]).includes(raw.visibility)) {
		return { ok: false, message: 'Invalid visibility mode.' };
	}

	return {
		ok: true,
		input: {
			name,
			shortDescription,
			fullDescription,
			websiteUrl,
			repositoryUrl,
			storeUrl,
			category: raw.category as ProjectCategory,
			pricingModel: raw.pricingModel,
			isOpenSource: raw.isOpenSource,
			visibility: raw.visibility as ProjectVisibility
		}
	};
}

/**
 * Parses the JSON body of POST /api/v1/projects. Snake-case keys map onto the
 * shared field set; wrong JSON types are rejected instead of coerced.
 */
export function parseProjectApiBody(body: unknown): ProjectValidation {
	if (!body || typeof body !== 'object' || Array.isArray(body)) {
		return { ok: false, message: 'The request body must be a JSON object.' };
	}
	const record = body as Record<string, unknown>;
	const errors: string[] = [];

	const text = (key: string): string => {
		const value = record[key];
		if (value === undefined || value === null) return '';
		if (typeof value !== 'string') {
			errors.push(`Field "${key}" must be a string.`);
			return '';
		}
		return value;
	};

	const name = text('name');
	const shortDescription = text('short_description');
	const fullDescription = text('full_description');
	const websiteUrl = text('website_url');
	const repositoryUrl = text('repository_url');
	const storeUrl = text('store_url');
	const category = text('category');
	const pricingModel = text('pricing_model');
	const visibility = text('visibility');

	let isOpenSource = false;
	const openSourceRaw = record.is_open_source;
	if (openSourceRaw !== undefined && openSourceRaw !== null) {
		if (typeof openSourceRaw !== 'boolean') {
			errors.push('Field "is_open_source" must be a boolean.');
		} else {
			isOpenSource = openSourceRaw;
		}
	}

	if (errors.length > 0) return { ok: false, message: errors[0] };

	return validateProjectFields({
		name,
		shortDescription,
		fullDescription,
		websiteUrl,
		repositoryUrl,
		storeUrl,
		category,
		pricingModel,
		isOpenSource,
		visibility
	});
}

export interface ProjectCreateActor {
	id: string;
	username: string;
	ip: string;
}

export type ProjectCreateOutcome =
	| { ok: true; projectId: string; slug: string }
	| { ok: false; status: 409; message: string };

/** Creates a project owned by the actor, enforcing the project limit and slug rules. */
export async function createProjectForUser(
	actor: ProjectCreateActor,
	input: ProjectCreateInput
): Promise<ProjectCreateOutcome> {
	const { limits, usage } = await getUserLimits(actor.id);
	const limitMessage = `Project limit reached. You can only own up to ${limits.maxProjects} projects.`;
	if (usage.projectsCount >= limits.maxProjects) {
		return { ok: false, status: 409, message: limitMessage };
	}

	let slug = await generateUniqueSlug(input.name);
	const projectId = crypto.randomUUID();
	const now = Math.floor(Date.now() / 1000);
	let created = false;

	for (let attempt = 0; attempt < 3 && !created; attempt++) {
		try {
			const outcome = db.transaction(
				(tx) => {
					const redirectCollision = tx
						.select({ oldSlug: projectSlugRedirects.oldSlug })
						.from(projectSlugRedirects)
						.where(eq(projectSlugRedirects.oldSlug, slug))
						.get();
					if (redirectCollision) return 'slug_conflict' as const;
					const owned = tx
						.select({ value: count() })
						.from(projects)
						.where(and(eq(projects.ownerId, actor.id), isNull(projects.deletedAt)))
						.get();
					if ((owned?.value ?? 0) >= limits.maxProjects) return 'limit' as const;

					tx.insert(projects)
						.values({
							id: projectId,
							ownerId: actor.id,
							name: input.name,
							slug,
							shortDescription: input.shortDescription,
							fullDescription: input.fullDescription,
							websiteUrl: input.websiteUrl,
							repositoryUrl: input.repositoryUrl,
							storeUrl: input.storeUrl,
							category: input.category,
							pricingModel: input.pricingModel,
							isOpenSource: input.isOpenSource ? 1 : 0,
							visibility: input.visibility,
							logoPath: null,
							leaderboardOptIn: 0,
							leaderboardStatus: 'not_requested',
							verificationStatus: 'unverified',
							moderationStatus: 'hidden',
							moderationReason: 'Awaiting initial listing review.',
							createdAt: now,
							updatedAt: now
						})
						.run();

					if (input.storeUrl) {
						tx.insert(dataSources)
							.values({
								id: crypto.randomUUID(),
								projectId,
								name: 'Chrome Web Store',
								sourceType: 'chrome_web_store',
								externalUrl: input.storeUrl,
								granularity: 'daily',
								createdAt: now,
								updatedAt: now
							})
							.run();
					}
					return 'created' as const;
				},
				{ behavior: 'immediate' }
			);
			if (outcome === 'limit') {
				return { ok: false, status: 409, message: limitMessage };
			}
			if (outcome === 'slug_conflict') {
				slug = `${slugify(input.name) || 'project'}-${crypto.randomUUID().slice(0, 8)}`;
				continue;
			}
			created = true;
		} catch (error) {
			if (!isSqliteUniqueConstraint(error) || attempt === 2) throw error;
			slug = `${slugify(input.name) || 'project'}-${crypto.randomUUID().slice(0, 8)}`;
		}
	}

	await logAuditEvent(
		actor.id,
		actor.username,
		'create_project',
		'project',
		projectId,
		{ name: input.name, slug, visibility: input.visibility },
		actor.ip
	);

	return { ok: true, projectId, slug };
}
