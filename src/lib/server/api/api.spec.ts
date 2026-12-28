import { beforeAll, describe, expect, it, vi } from 'vitest';
import crypto from 'crypto';
import { and, eq } from 'drizzle-orm';
import { initDb } from '../db/setup';
import db from '../db';
import { apiTokens, auditLogs, dataSources, importBatches, metricDefinitions, projectEvents, projectMembers, projects, users } from '../db/schema';
import { generateApiToken, hashApiToken, apiTokenDisplayPrefix } from '../api-token';
import { API_FAILURE_RATE_LIMIT, API_TOKEN_RATE_LIMIT, authenticateApiRequest } from './auth';
import { GET as getMe } from '../../../routes/api/v1/me/+server';
import { GET as listProjects, POST as createProjectRoute } from '../../../routes/api/v1/projects/+server';
import { GET as getProject } from '../../../routes/api/v1/projects/[projectId]/+server';
import { GET as getObservations } from '../../../routes/api/v1/projects/[projectId]/observations/+server';
import { GET as listImports, POST as uploadImport } from '../../../routes/api/v1/projects/[projectId]/imports/+server';
import { GET as getImport } from '../../../routes/api/v1/projects/[projectId]/imports/[batchId]/+server';
import { POST as rollbackImport } from '../../../routes/api/v1/projects/[projectId]/imports/[batchId]/rollback/+server';
import { POST as confirmDraft } from '../../../routes/api/v1/projects/[projectId]/drafts/[draftId]/confirm/+server';
import { DELETE as discardDraft } from '../../../routes/api/v1/projects/[projectId]/drafts/[draftId]/+server';
import { GET as listEvents } from '../../../routes/api/v1/projects/[projectId]/events/+server';
import { GET as catchAllGet } from '../../../routes/api/v1/[...rest]/+server';

type SafeUser = Omit<typeof users.$inferSelect, 'passwordHash'>;

interface EventOptions {
	user: SafeUser | null;
	params?: Record<string, string>;
	path: string;
	method?: string;
	body?: BodyInit;
	headers?: Record<string, string>;
	ip?: string;
}

// Route handlers only read request, url, params, locals, and getClientAddress;
// everything else in a RequestEvent is irrelevant to them.
function makeEvent(options: EventOptions) {
	const url = new URL(`http://localhost${options.path}`);
	return {
		request: new Request(url, { method: options.method ?? 'GET', headers: options.headers, body: options.body }),
		url,
		params: options.params ?? {},
		locals: {
			user: options.user,
			session: null,
			apiToken: options.user ? { id: 'test-token', name: 'test', prefix: 'kda_test' } : null
		},
		getClientAddress: () => options.ip ?? '127.0.0.1'
	};
}

async function callRoute<H extends (event: never) => Response | Promise<Response>>(handler: H, options: EventOptions) {
	return handler(makeEvent(options) as never);
}

async function readJson(response: Response) {
	return (await response.json()) as Record<string, any>;
}

async function createUser(label: string, overrides: Partial<typeof users.$inferInsert> = {}): Promise<SafeUser> {
	const id = crypto.randomUUID();
	const username = `${label}_${id.slice(0, 8)}`;
	const now = Math.floor(Date.now() / 1000);
	await db.insert(users).values({
		id,
		username,
		normalizedUsername: username.toLowerCase(),
		displayName: username,
		passwordHash: 'not-a-real-hash',
		role: 'user',
		status: 'active',
		createdAt: now,
		updatedAt: now,
		...overrides
	});
	const row = (await db.select().from(users).where(eq(users.id, id)).limit(1))[0];
	const { passwordHash: _passwordHash, ...safeUser } = row;
	return safeUser;
}

async function createProject(ownerId: string, overrides: Partial<typeof projects.$inferInsert> = {}) {
	const id = crypto.randomUUID();
	const now = Math.floor(Date.now() / 1000);
	await db.insert(projects).values({
		id,
		ownerId,
		name: `Project ${id.slice(0, 8)}`,
		slug: `project-${id.slice(0, 8)}`,
		shortDescription: 'Short description',
		fullDescription: 'Full description',
		category: 'developer-tools',
		visibility: 'public',
		createdAt: now,
		updatedAt: now,
		...overrides
	});
	return (await db.select().from(projects).where(eq(projects.id, id)).limit(1))[0];
}

async function createSource(projectId: string, sourceType: 'generic_csv' | 'chrome_web_store' = 'generic_csv') {
	const id = crypto.randomUUID();
	const now = Math.floor(Date.now() / 1000);
	await db.insert(dataSources).values({
		id,
		projectId,
		name: `${sourceType} source`,
		sourceType,
		granularity: 'daily',
		createdAt: now,
		updatedAt: now
	});
	return (await db.select().from(dataSources).where(eq(dataSources.id, id)).limit(1))[0];
}

async function createApiKey(userId: string, overrides: Partial<typeof apiTokens.$inferInsert> = {}) {
	const id = crypto.randomUUID();
	const plaintext = generateApiToken();
	const now = Math.floor(Date.now() / 1000);
	await db.insert(apiTokens).values({
		id,
		userId,
		name: 'Test key',
		tokenHash: hashApiToken(plaintext),
		tokenPrefix: apiTokenDisplayPrefix(plaintext),
		createdAt: now,
		...overrides
	});
	return { id, plaintext };
}

function bearerOptions(user: SafeUser, path: string, extra: Partial<EventOptions> = {}): EventOptions {
	return { user, path, ...extra };
}

beforeAll(async () => {
	await initDb();
});

describe('API bearer authentication', () => {
	it('accepts a valid key, resolves the owner, and records last_used_at', async () => {
		const user = await createUser('auth');
		const key = await createApiKey(user.id);

		const result = await authenticateApiRequest({
			request: new Request('http://localhost/api/v1/me', { headers: { authorization: `Bearer ${key.plaintext}` } }),
			getClientAddress: () => '198.51.100.10'
		});

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.user.id).toBe(user.id);
		expect(result.user).not.toHaveProperty('passwordHash');
		expect(result.token.id).toBe(key.id);
		const stored = (await db.select().from(apiTokens).where(eq(apiTokens.id, key.id)).limit(1))[0];
		expect(stored.lastUsedAt).not.toBeNull();
	});

	it('rejects missing, malformed, and unknown keys with one generic 401', async () => {
		const cases: Array<Record<string, string>> = [
			{},
			{ authorization: 'Basic abc' },
			{ authorization: 'Bearer' },
			{ authorization: 'Bearer not-a-key' },
			{ authorization: `Bearer ${generateApiToken()}` },
			{ cookie: 'session=0123456789abcdef' }
		];
		for (const headers of cases) {
			const result = await authenticateApiRequest({
				request: new Request('http://localhost/api/v1/me', { headers }),
				getClientAddress: () => `198.51.100.${Math.floor(Math.random() * 200) + 11}`
			});
			expect(result.ok).toBe(false);
			if (result.ok) continue;
			expect(result.response.status).toBe(401);
			expect(result.response.headers.get('www-authenticate')).toBe('Bearer');
			const body = await readJson(result.response.clone());
			expect(body.error.code).toBe('unauthorized');
		}
	});

	it('rejects revoked keys, expired keys, and keys of non-active users', async () => {
		const user = await createUser('revoked');
		const now = Math.floor(Date.now() / 1000);
		const revoked = await createApiKey(user.id, { revokedAt: now });
		const expired = await createApiKey(user.id, { expiresAt: now - 10 });
		const banned = await createUser('banned', { status: 'banned' });
		const pending = await createUser('pending', { status: 'pending' });
		const bannedKey = await createApiKey(banned.id);
		const pendingKey = await createApiKey(pending.id);

		for (const plaintext of [revoked.plaintext, expired.plaintext, bannedKey.plaintext, pendingKey.plaintext]) {
			const result = await authenticateApiRequest({
				request: new Request('http://localhost/api/v1/me', { headers: { authorization: `Bearer ${plaintext}` } }),
				getClientAddress: () => '198.51.100.99'
			});
			expect(result.ok).toBe(false);
			if (result.ok) continue;
			expect(result.response.status).toBe(401);
		}
	});

	it('enforces the per-IP failure budget and the per-key request budget', async () => {
		const user = await createUser('ratelimit');
		const key = await createApiKey(user.id);
		const failureIp = `10.20.${Math.floor(Math.random() * 200)}.${Math.floor(Math.random() * 200)}`;
		const validKeyIp = `10.21.${Math.floor(Math.random() * 200)}.${Math.floor(Math.random() * 200)}`;

		vi.stubEnv('DISABLE_RATE_LIMIT', 'false');
		vi.stubEnv('NODE_ENV', 'production');
		try {
			const bogus = `Bearer ${generateApiToken()}`;
			for (let i = 0; i < API_FAILURE_RATE_LIMIT; i++) {
				const result = await authenticateApiRequest({
					request: new Request('http://localhost/api/v1/me', { headers: { authorization: bogus } }),
					getClientAddress: () => failureIp
				});
				expect(result.ok).toBe(false);
				if (!result.ok) expect(result.response.status).toBe(401);
			}
			const blocked = await authenticateApiRequest({
				request: new Request('http://localhost/api/v1/me', { headers: { authorization: bogus } }),
				getClientAddress: () => failureIp
			});
			expect(blocked.ok).toBe(false);
			if (!blocked.ok) {
				expect(blocked.response.status).toBe(429);
				expect(blocked.response.headers.get('retry-after')).toBe('60');
			}

			// A valid key from another IP still works until its per-minute budget is spent.
			const validRequest = () =>
				new Request('http://localhost/api/v1/me', { headers: { authorization: `Bearer ${key.plaintext}` } });
			const first = await authenticateApiRequest({ request: validRequest(), getClientAddress: () => validKeyIp });
			expect(first.ok).toBe(true);
			for (let i = 0; i < API_TOKEN_RATE_LIMIT - 1; i++) {
				const result = await authenticateApiRequest({ request: validRequest(), getClientAddress: () => validKeyIp });
				expect(result.ok).toBe(true);
			}
			const limited = await authenticateApiRequest({ request: validRequest(), getClientAddress: () => validKeyIp });
			expect(limited.ok).toBe(false);
			if (!limited.ok) {
				expect(limited.response.status).toBe(429);
				expect(limited.response.headers.get('retry-after')).toBe('60');
			}
		} finally {
			vi.unstubAllEnvs();
		}
	});
});

describe('/api/v1/me and project listing', () => {
	it('returns the key owner, key metadata, and server time', async () => {
		const user = await createUser('me');
		const response = await callRoute(getMe, bearerOptions(user, '/api/v1/me'));
		expect(response.status).toBe(200);
		expect(response.headers.get('cache-control')).toBe('no-store');
		const body = await readJson(response);
		expect(body.user).toEqual({ id: user.id, username: user.username, role: 'user', status: 'active' });
		expect(body.token.prefix).toBe('kda_test');
		expect(Number.isNaN(Date.parse(body.server_time))).toBe(false);
	});

	it('refuses handlers when no API key authenticated the request', async () => {
		const response = await callRoute(getMe, { user: null, path: '/api/v1/me' });
		expect(response.status).toBe(401);
	});

	it('lists owned projects, member projects, and hides foreign private projects', async () => {
		const owner = await createUser('owner');
		const editor = await createUser('editor');
		const stranger = await createUser('stranger');
		const owned = await createProject(owner.id);
		const shared = await createProject(owner.id, { visibility: 'private' });
		const foreignPrivate = await createProject(stranger.id, { visibility: 'private' });
		await db.insert(projectMembers).values({
			id: crypto.randomUUID(),
			projectId: shared.id,
			userId: editor.id,
			role: 'editor',
			createdAt: Math.floor(Date.now() / 1000)
		});

		const ownerList = await readJson(await callRoute(listProjects, bearerOptions(owner, '/api/v1/projects')));
		expect(ownerList.projects.map((project: any) => project.id)).toEqual(expect.arrayContaining([owned.id, shared.id]));
		expect(ownerList.projects.find((project: any) => project.id === owned.id).role).toBe('owner');
		expect(ownerList.projects.find((project: any) => project.id === foreignPrivate.id)).toBeUndefined();

		const editorList = await readJson(await callRoute(listProjects, bearerOptions(editor, '/api/v1/projects')));
		expect(editorList.projects.map((project: any) => project.id)).toContain(shared.id);
		expect(editorList.projects.map((project: any) => project.id)).not.toContain(owned.id);
		expect(editorList.projects.find((project: any) => project.id === shared.id).role).toBe('editor');

		const strangerList = await readJson(await callRoute(listProjects, bearerOptions(stranger, '/api/v1/projects')));
		expect(strangerList.projects.map((project: any) => project.id)).not.toContain(shared.id);
	});

	it('excludes banned projects and shows all active projects to admins', async () => {
		const admin = await createUser('admin', { role: 'admin' });
		const owner = await createUser('bannedproject');
		const banned = await createProject(owner.id, { moderationStatus: 'banned' });
		const visible = await createProject(owner.id);

		const adminList = await readJson(await callRoute(listProjects, bearerOptions(admin, '/api/v1/projects')));
		const ids = adminList.projects.map((project: any) => project.id);
		expect(ids).toContain(visible.id);
		expect(ids).not.toContain(banned.id);
		expect(adminList.projects.find((project: any) => project.id === visible.id).role).toBe('admin');

		const ownerList = await readJson(await callRoute(listProjects, bearerOptions(owner, '/api/v1/projects')));
		const ownerIds = ownerList.projects.map((project: any) => project.id);
		expect(ownerIds).toContain(visible.id);
		expect(ownerIds).not.toContain(banned.id);
	});

	it('returns 404 for unknown or foreign private projects and 200 for public viewers', async () => {
		const owner = await createUser('detailowner');
		const viewer = await createUser('detailviewer');
		const privateProject = await createProject(owner.id, { visibility: 'private' });
		const publicProject = await createProject(owner.id, { visibility: 'public' });

		const hidden = await callRoute(getProject, bearerOptions(viewer, `/api/v1/projects/${privateProject.id}`, { params: { projectId: privateProject.id } }));
		expect(hidden.status).toBe(404);
		expect((await readJson(hidden)).error.code).toBe('not_found');

		const missing = await callRoute(getProject, bearerOptions(owner, '/api/v1/projects/does-not-exist', { params: { projectId: 'does-not-exist' } }));
		expect(missing.status).toBe(404);

		const publicDetail = await callRoute(getProject, bearerOptions(viewer, `/api/v1/projects/${publicProject.id}`, { params: { projectId: publicProject.id } }));
		expect(publicDetail.status).toBe(200);
		const publicBody = await readJson(publicDetail);
		expect(publicBody.project.id).toBe(publicProject.id);
		expect(publicBody.project.role).toBe('viewer');
		expect(Array.isArray(publicBody.sources)).toBe(true);
		expect(Array.isArray(publicBody.metrics)).toBe(true);
	});
});

describe('/api/v1 import pipeline', () => {
	const csv = 'Date,Users\n2026-01-01,5\n2026-01-02,7\n';

	async function setupProject() {
		const owner = await createUser('importowner');
		const project = await createProject(owner.id);
		const source = await createSource(project.id);
		return { owner, project, source };
	}

	function upload(owner: SafeUser, projectId: string, sourceId: string, body = csv, filename = 'upload.csv') {
		return callRoute(uploadImport, {
			user: owner,
			path: `/api/v1/projects/${projectId}/imports?source=${sourceId}&filename=${filename}`,
			params: { projectId },
			method: 'POST',
			headers: { 'content-type': 'text/csv' },
			body
		});
	}

	it('stages a draft needing mapping, confirms it, and exposes the imported observations', async () => {
		const { owner, project, source } = await setupProject();

		const draftResponse = await upload(owner, project.id, source.id);
		expect(draftResponse.status).toBe(201);
		const draft = await readJson(draftResponse);
		expect(draft.status).toBe('needs_mapping');
		expect(draft.headers).toEqual(['Date', 'Users']);
		expect(draft.row_count).toBe(2);
		expect(typeof draft.draft_id).toBe('string');
		expect(draft.expires_at).toBeTruthy();

		// Invalid mapping is rejected before anything is imported.
		const invalid = await callRoute(confirmDraft, {
			user: owner,
			path: `/api/v1/projects/${project.id}/drafts/${draft.draft_id}/confirm`,
			params: { projectId: project.id, draftId: draft.draft_id },
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ date_column: 'Date', metrics: [] })
		});
		expect(invalid.status).toBe(400);
		expect((await readJson(invalid)).error.code).toBe('invalid_request');

		const confirmResponse = await callRoute(confirmDraft, {
			user: owner,
			path: `/api/v1/projects/${project.id}/drafts/${draft.draft_id}/confirm`,
			params: { projectId: project.id, draftId: draft.draft_id },
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				date_column: 'Date',
				date_format: 'YYYY-MM-DD',
				metrics: [{ column: 'Users', metric_type: 'active_users', name: 'Active Users', aggregation: 'latest' }]
			})
		});
		expect(confirmResponse.status).toBe(201);
		const confirmed = await readJson(confirmResponse);
		expect(confirmed.status).toBe('imported');
		expect(confirmed.row_count).toBe(2);
		expect(typeof confirmed.batch_id).toBe('string');

		// Confirming the same draft again fails: it was already consumed.
		const replay = await callRoute(confirmDraft, {
			user: owner,
			path: `/api/v1/projects/${project.id}/drafts/${draft.draft_id}/confirm`,
			params: { projectId: project.id, draftId: draft.draft_id },
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ date_column: 'Date', metrics: [{ column: 'Users' }] })
		});
		expect(replay.status).toBe(404);

		// The same file uploaded again is detected as a duplicate.
		const duplicate = await upload(owner, project.id, source.id);
		expect(duplicate.status).toBe(200);
		expect((await readJson(duplicate)).status).toBe('duplicate');

		// Import history and detail expose the completed batch.
		const history = await readJson(await callRoute(listImports, bearerOptions(owner, `/api/v1/projects/${project.id}/imports`, { params: { projectId: project.id } })));
		expect(history.imports).toHaveLength(1);
		expect(history.imports[0]).toMatchObject({
			id: confirmed.batch_id,
			source_id: source.id,
			filename: 'upload.csv',
			status: 'completed',
			row_count: 2,
			start_date: '2026-01-01',
			end_date: '2026-01-02'
		});
		expect(history.imports[0]).not.toHaveProperty('stored_filename');
		expect(history.has_more).toBe(false);

		const detail = await readJson(await callRoute(getImport, bearerOptions(owner, `/api/v1/projects/${project.id}/imports/${confirmed.batch_id}`, { params: { projectId: project.id, batchId: confirmed.batch_id } })));
		expect(detail.import.id).toBe(confirmed.batch_id);
		expect(detail.import.mapping_config.dateColumn).toBe('Date');

		// Project detail exposes the metric with coverage; the observations endpoint the series.
		const projectDetail = await readJson(await callRoute(getProject, bearerOptions(owner, `/api/v1/projects/${project.id}`, { params: { projectId: project.id } })));
		expect(projectDetail.metrics).toHaveLength(1);
		const metric = projectDetail.metrics[0];
		expect(metric).toMatchObject({
			metric_type: 'active_users',
			name: 'Active Users',
			first_date: '2026-01-01',
			last_date: '2026-01-02',
			observation_count: 2
		});

		const observations = await readJson(await callRoute(getObservations, bearerOptions(owner, `/api/v1/projects/${project.id}/observations?metric=${metric.id}`, { params: { projectId: project.id } })));
		expect(observations.observations).toEqual([
			{ date: '2026-01-01', value: 5, dimensions: {} },
			{ date: '2026-01-02', value: 7, dimensions: {} }
		]);

		const bounded = await readJson(await callRoute(getObservations, bearerOptions(owner, `/api/v1/projects/${project.id}/observations?metric=${metric.id}&from=2026-01-02&to=2026-01-02`, { params: { projectId: project.id } })));
		expect(bounded.observations).toHaveLength(1);
		expect(bounded.observations[0].value).toBe(7);

		const invalidRange = await callRoute(getObservations, bearerOptions(owner, `/api/v1/projects/${project.id}/observations?metric=${metric.id}&from=2026-02-01&to=2026-01-01`, { params: { projectId: project.id } }));
		expect(invalidRange.status).toBe(400);

		const missingMetric = await callRoute(getObservations, bearerOptions(owner, `/api/v1/projects/${project.id}/observations`, { params: { projectId: project.id } }));
		expect(missingMetric.status).toBe(400);
	});

	it('auto-imports recognized store exports without a draft round trip', async () => {
		const owner = await createUser('autoowner');
		const project = await createProject(owner.id);
		const source = await createSource(project.id, 'chrome_web_store');
		const chromeCsv = 'Datum,Installationen\n22.04.26,4\n23.04.26,5\n';

		const response = await upload(owner, project.id, source.id, chromeCsv, 'chrome-export.csv');
		expect(response.status).toBe(201);
		const body = await readJson(response);
		expect(body).toMatchObject({ status: 'imported', row_count: 2, detected_importer: 'chrome_auto' });
		expect(body.draft_id).toBeUndefined();

		const batch = await readJson(await callRoute(getImport, bearerOptions(owner, `/api/v1/projects/${project.id}/imports/${body.batch_id}`, { params: { projectId: project.id, batchId: body.batch_id } })));
		expect(batch.import.start_date).toBe('2026-04-22');
		expect(batch.import.end_date).toBe('2026-04-23');
	});

	it('discards pending drafts and answers 404 for unknown drafts', async () => {
		const { owner, project, source } = await setupProject();
		const draft = await readJson(await upload(owner, project.id, source.id));
		expect(draft.status).toBe('needs_mapping');

		const discarded = await callRoute(discardDraft, {
			user: owner,
			path: `/api/v1/projects/${project.id}/drafts/${draft.draft_id}`,
			params: { projectId: project.id, draftId: draft.draft_id },
			method: 'DELETE'
		});
		expect(discarded.status).toBe(200);
		expect((await readJson(discarded)).status).toBe('discarded');

		const again = await callRoute(discardDraft, {
			user: owner,
			path: `/api/v1/projects/${project.id}/drafts/${draft.draft_id}`,
			params: { projectId: project.id, draftId: draft.draft_id },
			method: 'DELETE'
		});
		expect(again.status).toBe(404);
	});

	it('enforces editor and owner permissions on imports and rollback', async () => {
		const { owner, project, source } = await setupProject();
		const viewer = await createUser('impviewer');
		const editor = await createUser('impeditor');
		await db.insert(projectMembers).values({
			id: crypto.randomUUID(),
			projectId: project.id,
			userId: editor.id,
			role: 'editor',
			createdAt: Math.floor(Date.now() / 1000)
		});

		// Public project: a non-member passes view checks but cannot upload or roll back.
		const viewerUpload = await upload(viewer, project.id, source.id);
		expect(viewerUpload.status).toBe(403);
		expect((await readJson(viewerUpload)).error.code).toBe('forbidden');

		// An editor can upload...
		const editorUpload = await upload(editor, project.id, source.id);
		expect(editorUpload.status).toBe(201);
		const editorDraft = await readJson(editorUpload);
		expect(editorDraft.status).toBe('needs_mapping');

		// ...but the owner cannot confirm the editor's draft (drafts belong to their uploader).
		const ownerConfirm = await callRoute(confirmDraft, {
			user: owner,
			path: `/api/v1/projects/${project.id}/drafts/${editorDraft.draft_id}/confirm`,
			params: { projectId: project.id, draftId: editorDraft.draft_id },
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ date_column: 'Date', metrics: [{ column: 'Users' }] })
		});
		expect(ownerConfirm.status).toBe(404);

		const confirmed = await callRoute(confirmDraft, {
			user: editor,
			path: `/api/v1/projects/${project.id}/drafts/${editorDraft.draft_id}/confirm`,
			params: { projectId: project.id, draftId: editorDraft.draft_id },
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ date_column: 'Date', metrics: [{ column: 'Users' }] })
		});
		expect(confirmed.status).toBe(201);
		const batchId = (await readJson(confirmed)).batch_id;

		// Rollback requires owner/admin rights.
		const editorRollback = await callRoute(rollbackImport, {
			user: editor,
			path: `/api/v1/projects/${project.id}/imports/${batchId}/rollback`,
			params: { projectId: project.id, batchId },
			method: 'POST'
		});
		expect(editorRollback.status).toBe(403);

		const ownerRollback = await callRoute(rollbackImport, {
			user: owner,
			path: `/api/v1/projects/${project.id}/imports/${batchId}/rollback`,
			params: { projectId: project.id, batchId },
			method: 'POST'
		});
		expect(ownerRollback.status).toBe(200);
		expect(await readJson(ownerRollback)).toMatchObject({ status: 'reverted', raw_file_deleted: true });

		// Reverting twice is a 404, and the observations are gone.
		const secondRollback = await callRoute(rollbackImport, {
			user: owner,
			path: `/api/v1/projects/${project.id}/imports/${batchId}/rollback`,
			params: { projectId: project.id, batchId },
			method: 'POST'
		});
		expect(secondRollback.status).toBe(404);

		const projectDetail = await readJson(await callRoute(getProject, bearerOptions(owner, `/api/v1/projects/${project.id}`, { params: { projectId: project.id } })));
		expect(projectDetail.metrics).toHaveLength(1);
		expect(projectDetail.metrics[0].observation_count).toBe(0);
	});

	it('rejects uploads without a source, empty bodies, and missing sources', async () => {
		const { owner, project, source } = await setupProject();

		const noSource = await callRoute(uploadImport, {
			user: owner,
			path: `/api/v1/projects/${project.id}/imports`,
			params: { projectId: project.id },
			method: 'POST',
			headers: { 'content-type': 'text/csv' },
			body: csv
		});
		expect(noSource.status).toBe(400);

		const empty = await upload(owner, project.id, source.id, '');
		expect(empty.status).toBe(400);
		expect((await readJson(empty)).error.code).toBe('invalid_request');

		const unknownSource = await upload(owner, project.id, 'not-a-source');
		expect(unknownSource.status).toBe(400);

		const formUpload = await callRoute(uploadImport, {
			user: owner,
			path: `/api/v1/projects/${project.id}/imports?source=${source.id}`,
			params: { projectId: project.id },
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: 'Date,Users=1'
		});
		expect(formUpload.status).toBe(400);

		// A private project is invisible to non-members, even for uploads.
		const stranger = await createUser('privatestranger');
		const privateProject = await createProject(owner.id, { visibility: 'private' });
		const privateSource = await createSource(privateProject.id);
		const privateUpload = await upload(stranger, privateProject.id, privateSource.id);
		expect(privateUpload.status).toBe(404);
	});

	it('lists project events for members and only published ones for public viewers', async () => {
		const { owner, project } = await setupProject();
		const viewer = await createUser('eventviewer');
		const now = Math.floor(Date.now() / 1000);
		await db.insert(projectEvents).values([
			{
				id: crypto.randomUUID(),
				projectId: project.id,
				date: '2026-01-01',
				title: 'Published event',
				category: 'release',
				isPublished: 1,
				createdById: owner.id,
				createdAt: now,
				updatedAt: now
			},
			{
				id: crypto.randomUUID(),
				projectId: project.id,
				date: '2026-02-01',
				title: 'Draft event',
				category: 'custom',
				isPublished: 0,
				createdById: owner.id,
				createdAt: now,
				updatedAt: now
			}
		]);

		const memberEvents = await readJson(await callRoute(listEvents, bearerOptions(owner, `/api/v1/projects/${project.id}/events`, { params: { projectId: project.id } })));
		expect(memberEvents.events.map((event: any) => event.title)).toEqual(['Published event', 'Draft event']);

		const viewerEvents = await readJson(await callRoute(listEvents, bearerOptions(viewer, `/api/v1/projects/${project.id}/events`, { params: { projectId: project.id } })));
		expect(viewerEvents.events.map((event: any) => event.title)).toEqual(['Published event']);
	});

	it('keeps pipeline validation failures as 400 and database faults as 500', async () => {
		const owner = await createUser('valowner');
		const project = await createProject(owner.id);
		const chromeSource = await createSource(project.id, 'chrome_web_store');
		// Recognized headers but no usable rows: auto-import fails with a validation error.
		const brokenChrome = 'Datum,Installationen\nkein-datum,abc\n';
		const failedImport = await upload(owner, project.id, chromeSource.id, brokenChrome, 'chrome-export.csv');
		expect(failedImport.status).toBe(400);
		const failedBody = await readJson(failedImport);
		expect(failedBody.error.code).toBe('invalid_request');
		expect(failedBody.error.message).toContain('valid observations');
		expect(JSON.stringify(failedBody)).not.toContain('Import failed:');

		// The failed attempt is preserved in history, but a failed batch cannot be rolled back.
		const failedBatch = (
			await db.select().from(importBatches).where(eq(importBatches.projectId, project.id)).limit(1)
		)[0];
		expect(failedBatch.status).toBe('failed');
		expect(failedBatch.errorMessage).toBeTruthy();
		const rollbackFailed = await callRoute(rollbackImport, {
			user: owner,
			path: `/api/v1/projects/${project.id}/imports/${failedBatch.id}/rollback`,
			params: { projectId: project.id, batchId: failedBatch.id },
			method: 'POST'
		});
		expect(rollbackFailed.status).toBe(404);

		// A mapping confirm whose CSV yields no usable observation fails as a client error, not a 500.
		const genericSource = await createSource(project.id);
		const draft = await readJson(await upload(owner, project.id, genericSource.id, 'Date,Users\nnot-a-date,abc\n'));
		expect(draft.status).toBe('needs_mapping');
		const unusableRows = await callRoute(confirmDraft, {
			user: owner,
			path: `/api/v1/projects/${project.id}/drafts/${draft.draft_id}/confirm`,
			params: { projectId: project.id, draftId: draft.draft_id },
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ date_column: 'Date', metrics: [{ column: 'Users' }] })
		});
		expect(unusableRows.status).toBe(400);
		const unusableBody = await readJson(unusableRows);
		expect(unusableBody.error.code).toBe('invalid_request');
		expect(unusableBody.error.message).toContain('valid observations');
	});

	it('rejects cross-project source and metric references', async () => {
		const owner = await createUser('crossowner');
		const other = await createUser('crossother');
		const project = await createProject(owner.id);
		const foreignProject = await createProject(other.id, { visibility: 'private' });
		const foreignSource = await createSource(foreignProject.id);
		const foreignMetricProject = await createProject(owner.id);
		const foreignMetricSource = await createSource(foreignMetricProject.id);
		const metricId = crypto.randomUUID();
		const now = Math.floor(Date.now() / 1000);
		await db.insert(metricDefinitions).values({
			id: metricId,
			sourceId: foreignMetricSource.id,
			metricType: 'installs',
			name: 'Installs',
			unit: 'count',
			aggregation: 'sum',
			isCumulative: 0,
			participatesInLeaderboard: 1,
			createdAt: now
		});

		const crossSource = await upload(owner, project.id, foreignSource.id);
		expect(crossSource.status).toBe(400);
		expect((await readJson(crossSource)).error.message).toContain('does not belong to this project');

		const crossMetric = await callRoute(getObservations, bearerOptions(owner, `/api/v1/projects/${project.id}/observations?metric=${metricId}`, { params: { projectId: project.id } }));
		expect(crossMetric.status).toBe(404);

		const foreignDetail = await callRoute(getProject, bearerOptions(owner, `/api/v1/projects/${foreignProject.id}`, { params: { projectId: foreignProject.id } }));
		expect(foreignDetail.status).toBe(404);
	});

	it('hides import failure diagnostics from public viewers', async () => {
		const owner = await createUser('diagowner');
		const viewer = await createUser('diagviewer');
		const project = await createProject(owner.id);
		const chromeSource = await createSource(project.id, 'chrome_web_store');
		await upload(owner, project.id, chromeSource.id, 'Datum,Installationen\nkein-datum,abc\n', 'chrome-export.csv');

		const ownerList = await readJson(await callRoute(listImports, bearerOptions(owner, `/api/v1/projects/${project.id}/imports`, { params: { projectId: project.id } })));
		expect(ownerList.imports).toHaveLength(1);
		expect(typeof ownerList.imports[0].error_message).toBe('string');

		const viewerList = await readJson(await callRoute(listImports, bearerOptions(viewer, `/api/v1/projects/${project.id}/imports`, { params: { projectId: project.id } })));
		expect(viewerList.imports).toHaveLength(1);
		expect(viewerList.imports[0]).not.toHaveProperty('error_message');
		expect(viewerList.imports[0].status).toBe('failed');

		const viewerDetail = await readJson(await callRoute(getImport, bearerOptions(viewer, `/api/v1/projects/${project.id}/imports/${ownerList.imports[0].id}`, { params: { projectId: project.id, batchId: ownerList.imports[0].id } })));
		expect(viewerDetail.import).not.toHaveProperty('error_message');
		expect(viewerDetail.import).not.toHaveProperty('reverted_by');
		expect(viewerDetail.import).not.toHaveProperty('raw_file_deleted_at');
		expect(viewerDetail.import.mapping_config).not.toBeNull();
	});

	it('pages import history with an opaque cursor without gaps or duplicates', async () => {
		const owner = await createUser('pageowner');
		const project = await createProject(owner.id);
		const source = await createSource(project.id);
		const batchIds: string[] = [];
		for (let i = 0; i < 3; i++) {
			const draft = await readJson(await upload(owner, project.id, source.id, `Date,Users\n2026-01-0${i + 1},${i + 1}\n`));
			const confirmed = await readJson(await callRoute(confirmDraft, {
				user: owner,
				path: `/api/v1/projects/${project.id}/drafts/${draft.draft_id}/confirm`,
				params: { projectId: project.id, draftId: draft.draft_id },
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ date_column: 'Date', metrics: [{ column: 'Users' }] })
			}));
			batchIds.push(confirmed.batch_id);
		}

		const firstPage = await readJson(await callRoute(listImports, bearerOptions(owner, `/api/v1/projects/${project.id}/imports?limit=2`, { params: { projectId: project.id } })));
		expect(firstPage.imports).toHaveLength(2);
		expect(firstPage.has_more).toBe(true);
		expect(typeof firstPage.next_cursor).toBe('string');

		const secondPage = await readJson(await callRoute(listImports, bearerOptions(owner, `/api/v1/projects/${project.id}/imports?limit=2&cursor=${encodeURIComponent(firstPage.next_cursor)}`, { params: { projectId: project.id } })));
		expect(secondPage.imports).toHaveLength(1);
		expect(secondPage.has_more).toBe(false);
		expect(secondPage.next_cursor).toBeNull();

		const seen = [...firstPage.imports, ...secondPage.imports].map((item: any) => item.id);
		expect(new Set(seen).size).toBe(3);
		expect(seen.sort()).toEqual([...batchIds].sort());

		const badCursor = await callRoute(listImports, bearerOptions(owner, `/api/v1/projects/${project.id}/imports?cursor=abc`, { params: { projectId: project.id } }));
		expect(badCursor.status).toBe(400);
		const badLimit = await callRoute(listImports, bearerOptions(owner, `/api/v1/projects/${project.id}/imports?limit=0`, { params: { projectId: project.id } }));
		expect(badLimit.status).toBe(400);
	});

	it('answers unknown /api/v1 paths with the JSON 404 envelope', async () => {
		const user = await createUser('notfound');
		const response = await callRoute(catchAllGet, bearerOptions(user, '/api/v1/nope'));
		expect(response.status).toBe(404);
		expect((await readJson(response)).error.code).toBe('not_found');
	});
});


describe('POST /api/v1/projects', () => {
	const validBody = {
		name: 'KoalaShot',
		short_description: 'Privacy-first full-page screenshots',
		full_description: 'Captures a complete page as one PNG and annotates it locally.',
		category: 'productivity',
		pricing_model: 'free',
		visibility: 'public',
		is_open_source: true,
		repository_url: 'https://github.com/Shik3i/KoalaShot',
		store_url: 'https://chromewebstore.google.com/detail/abcdefghijklmnopabcdefghijklmnop'
	};

	function postProject(user: SafeUser, body: unknown) {
		return callRoute(
			createProjectRoute,
			bearerOptions(user, '/api/v1/projects', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: typeof body === 'string' ? body : JSON.stringify(body)
			})
		);
	}

	it('creates a project with the same rules as the web form', async () => {
		const user = await createUser('creator');
		const response = await postProject(user, validBody);
		expect(response.status).toBe(201);
		expect(response.headers.get('cache-control')).toBe('no-store');
		const body = await readJson(response);
		expect(body.project.name).toBe('KoalaShot');
		expect(body.project.slug).toContain('koalashot');
		expect(body.project.role).toBe('owner');
		expect(body.project.moderation_status).toBe('hidden');
		expect(body.project.visibility).toBe('public');
		expect(body.project.is_open_source).toBe(true);
		expect(body.project.pricing_model).toBe('free');

		const row = (await db.select().from(projects).where(eq(projects.id, body.project.id)).limit(1))[0];
		expect(row.ownerId).toBe(user.id);
		expect(row.moderationReason).toBe('Awaiting initial listing review.');
		expect(row.repositoryUrl).toBe('https://github.com/Shik3i/KoalaShot');

		const sources = await db.select().from(dataSources).where(eq(dataSources.projectId, row.id));
		expect(sources).toHaveLength(1);
		expect(sources[0].sourceType).toBe('chrome_web_store');
		expect(sources[0].externalUrl).toBe(validBody.store_url);

		const audits = await db
			.select()
			.from(auditLogs)
			.where(and(eq(auditLogs.actorId, user.id), eq(auditLogs.action, 'create_project')));
		expect(audits).toHaveLength(1);
		expect(audits[0].targetId).toBe(row.id);
	});

	it('creates a minimal project without store source and defaults is_open_source to false', async () => {
		const user = await createUser('minimal');
		const response = await postProject(user, {
			name: 'Minimal Tool',
			short_description: 'Small description',
			category: 'other',
			pricing_model: 'freemium',
			visibility: 'unlisted'
		});
		expect(response.status).toBe(201);
		const body = await readJson(response);
		expect(body.project.is_open_source).toBe(false);
		expect(body.project.store_url).toBeNull();
		const sources = await db.select().from(dataSources).where(eq(dataSources.projectId, body.project.id));
		expect(sources).toHaveLength(0);
	});

	it('rejects invalid JSON, wrong types, and rule violations with 400', async () => {
		const user = await createUser('badcreator');

		const badJson = await postProject(user, '{not json');
		expect(badJson.status).toBe(400);
		expect((await readJson(badJson)).error.code).toBe('invalid_request');

		const arrayBody = await postProject(user, []);
		expect(arrayBody.status).toBe(400);

		const wrongType = await postProject(user, { ...validBody, name: 42 });
		expect(wrongType.status).toBe(400);
		expect((await readJson(wrongType)).error.message).toContain('"name"');

		const wrongBool = await postProject(user, { ...validBody, is_open_source: 'yes' });
		expect(wrongBool.status).toBe(400);

		const noRepo = await postProject(user, { ...validBody, repository_url: '' });
		expect(noRepo.status).toBe(400);
		expect((await readJson(noRepo)).error.message).toContain('repository URL');

		const badCategory = await postProject(user, { ...validBody, category: 'games' });
		expect(badCategory.status).toBe(400);

		const httpRepo = await postProject(user, { ...validBody, repository_url: 'http://github.com/x/y' });
		expect(httpRepo.status).toBe(400);

		const created = await db.select().from(projects).where(eq(projects.ownerId, user.id));
		expect(created).toHaveLength(0);
	});

	it('answers 409 once the owner reached the project limit', async () => {
		const user = await createUser('limited');
		for (let i = 0; i < 5; i++) {
			await createProject(user.id);
		}
		const response = await postProject(user, validBody);
		expect(response.status).toBe(409);
		const body = await readJson(response);
		expect(body.error.code).toBe('conflict');
		expect(body.error.message).toContain('Project limit reached');
		expect(await db.select().from(projects).where(eq(projects.ownerId, user.id))).toHaveLength(5);
	});

	it('requires authentication', async () => {
		const response = await callRoute(
			createProjectRoute,
			{ user: null, path: '/api/v1/projects', method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(validBody) }
		);
		expect(response.status).toBe(401);
	});
});
