import type { RequestHandler } from './$types';
import { eq } from 'drizzle-orm';
import db from '$lib/server/db';
import { projects } from '$lib/server/db/schema';
import { clientAddress } from '$lib/server/api/auth';
import {
	apiError,
	apiFailure,
	apiInvalidRequest,
	apiJson,
	apiPayloadTooLarge,
	apiUnauthorized
} from '$lib/server/api/http';
import { listAccessibleProjects, serializeProject, serializeProjectSummary } from '$lib/server/api/serialize';
import { createProjectForUser, parseProjectApiBody } from '$lib/server/project-create';

const MAX_PROJECT_BODY_BYTES = 64 * 1024;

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

/**
 * POST /api/v1/projects — creates a project owned by the key owner.
 *
 * JSON body (keys are snake_case):
 * {
 *   "name": "KoalaShot", "short_description": "…", "full_description": "…",
 *   "category": "productivity", "pricing_model": "free", "visibility": "public",
 *   "is_open_source": true, "repository_url": "https://github.com/…",
 *   "website_url": "https://…", "store_url": "https://chromewebstore.google.com/…"
 * }
 * Same validation, quota, slug rules, initial Chrome source and audit event as
 * the web form. New projects start hidden until an admin approves the listing.
 */
export const POST: RequestHandler = async (event) => {
	const { locals, request } = event;
	if (!locals.user || !locals.apiToken) return apiUnauthorized();

	const declaredLength = Number(request.headers.get('content-length') || '0');
	if (Number.isFinite(declaredLength) && declaredLength > MAX_PROJECT_BODY_BYTES) {
		return apiPayloadTooLarge('The project request body must be at most 64KB.');
	}

	let rawBody: string;
	try {
		rawBody = await request.text();
	} catch {
		return apiInvalidRequest('The request body must be valid JSON.');
	}
	if (Buffer.byteLength(rawBody, 'utf8') > MAX_PROJECT_BODY_BYTES) {
		return apiPayloadTooLarge('The project request body must be at most 64KB.');
	}

	let body: unknown;
	try {
		body = JSON.parse(rawBody);
	} catch {
		return apiInvalidRequest('The request body must be valid JSON.');
	}

	const parsed = parseProjectApiBody(body);
	if (!parsed.ok) return apiInvalidRequest(parsed.message);

	try {
		const outcome = await createProjectForUser(
			{ id: locals.user.id, username: locals.user.username, ip: clientAddress(event) },
			parsed.input
		);
		if (!outcome.ok) return apiError(outcome.status, 'conflict', outcome.message);

		const row = (await db.select().from(projects).where(eq(projects.id, outcome.projectId)).limit(1))[0];
		const role = locals.user.role === 'admin' ? 'admin' : 'owner';
		return apiJson({ project: serializeProject(row, role) }, 201);
	} catch (error) {
		return apiFailure(error);
	}
};
