import { beforeAll, describe, expect, it } from 'vitest';
import crypto from 'crypto';
import { and, eq } from 'drizzle-orm';
import { isRedirect } from '@sveltejs/kit';
import { initDb } from './db/setup';
import db from './db';
import { apiTokens, auditLogs, users } from './db/schema';
import { API_TOKEN_MAX_ACTIVE_PER_USER, apiTokenDisplayPrefix, hashApiToken, isWellFormedApiToken } from './api-token';
import { actions, load } from '../../routes/app/account/tokens/+page.server';

type SafeUser = Omit<typeof users.$inferSelect, 'passwordHash'>;

async function createUser(label: string): Promise<SafeUser> {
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
		updatedAt: now
	});
	const row = (await db.select().from(users).where(eq(users.id, id)).limit(1))[0];
	const { passwordHash: _passwordHash, ...safe } = row;
	return safe;
}

function actionEvent(user: SafeUser | null, fields: Record<string, string>) {
	const body = new URLSearchParams(fields);
	return {
		request: new Request('http://localhost/app/account/tokens', {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body
		}),
		locals: { user, session: null, apiToken: null },
		getClientAddress: () => '203.0.113.7'
	};
}

async function auditEvents(userId: string, action: string) {
	return db
		.select()
		.from(auditLogs)
		.where(and(eq(auditLogs.actorId, userId), eq(auditLogs.action, action)));
}

beforeAll(async () => {
	await initDb();
});

describe('account API key actions', () => {
	it('creates a key, stores only its hash and prefix, and audits without the secret', async () => {
		const user = await createUser('tokencreate');
		const result = (await actions.createToken(
			actionEvent(user, { name: 'Hermes agent', expires_in: '30' }) as never
		)) as { success?: string; token?: string };

		expect(result.token).toBeTruthy();
		expect(isWellFormedApiToken(result.token as string)).toBe(true);

		const rows = await db.select().from(apiTokens).where(eq(apiTokens.userId, user.id));
		expect(rows).toHaveLength(1);
		const row = rows[0];
		expect(row.name).toBe('Hermes agent');
		expect(row.tokenHash).toBe(hashApiToken(result.token as string));
		expect(row.tokenPrefix).toBe(apiTokenDisplayPrefix(result.token as string));
		expect(row.revokedAt).toBeNull();
		expect(row.expiresAt).not.toBeNull();
		expect(row.expiresAt).toBeGreaterThan(Math.floor(Date.now() / 1000) + 29 * 24 * 60 * 60);
		// The plaintext key must never be persisted anywhere.
		expect(JSON.stringify(row)).not.toContain(result.token as string);

		const audits = await auditEvents(user.id, 'api_token_created');
		expect(audits).toHaveLength(1);
		expect(audits[0].metadata).toContain('Hermes agent');
		expect(audits[0].metadata).not.toContain(result.token as string);

		// The page model never exposes the token hash.
		const data = (await load({
			locals: { user, session: null, apiToken: null },
			setHeaders: () => {}
		} as never)) as { tokens: Array<Record<string, unknown>> };
		expect(data.tokens).toHaveLength(1);
		expect(data.tokens[0]).not.toHaveProperty('tokenHash');
		expect(data.tokens[0].prefix).toBe(row.tokenPrefix);
		expect(data.tokens[0].status).toBe('active');
	});

	it('rejects a missing name and enforces the active-key cap', async () => {
		const user = await createUser('tokenlimit');
		const invalid = (await actions.createToken(actionEvent(user, { name: '   ' }) as never)) as {
			status?: number;
			data?: { error?: string };
		};
		expect(invalid.status).toBe(400);
		expect(invalid.data?.error).toContain('Key name');

		for (let i = 0; i < API_TOKEN_MAX_ACTIVE_PER_USER; i++) {
			const created = (await actions.createToken(
				actionEvent(user, { name: `Key ${i}`, expires_in: 'never' }) as never
			)) as { token?: string };
			expect(created.token).toBeTruthy();
		}
		const overflow = (await actions.createToken(actionEvent(user, { name: 'One too many' }) as never)) as {
			status?: number;
			data?: { error?: string };
		};
		expect(overflow.status).toBe(400);
		expect(overflow.data?.error).toContain(`at most ${API_TOKEN_MAX_ACTIVE_PER_USER}`);
		const count = await db.select().from(apiTokens).where(eq(apiTokens.userId, user.id));
		expect(count).toHaveLength(API_TOKEN_MAX_ACTIVE_PER_USER);
	});

	it('revokes only the owner\u2019s keys and audits the revocation once', async () => {
		const owner = await createUser('tokenowner');
		const stranger = await createUser('tokenstranger');
		const created = (await actions.createToken(actionEvent(owner, { name: 'Revoke me' }) as never)) as {
			token?: string;
		};
		const tokenRow = (
			await db.select().from(apiTokens).where(eq(apiTokens.tokenHash, hashApiToken(created.token as string)))
		)[0];

		const foreign = (await actions.revokeToken(actionEvent(stranger, { tokenId: tokenRow.id }) as never)) as {
			status?: number;
			data?: { error?: string };
		};
		expect(foreign.status).toBe(404);
		const unchanged = (await db.select().from(apiTokens).where(eq(apiTokens.id, tokenRow.id)))[0];
		expect(unchanged.revokedAt).toBeNull();

		const revoked = (await actions.revokeToken(actionEvent(owner, { tokenId: tokenRow.id }) as never)) as {
			success?: string;
		};
		expect(revoked.success).toContain('revoked');
		const afterRevoke = (await db.select().from(apiTokens).where(eq(apiTokens.id, tokenRow.id)))[0];
		expect(afterRevoke.revokedAt).not.toBeNull();

		// Revoking again is idempotent and does not write another audit event.
		await actions.revokeToken(actionEvent(owner, { tokenId: tokenRow.id }) as never);
		expect(await auditEvents(owner.id, 'api_token_revoked')).toHaveLength(1);

		const unknown = (await actions.revokeToken(actionEvent(owner, { tokenId: 'missing' }) as never)) as {
			status?: number;
		};
		expect(unknown.status).toBe(404);
	});

	it('redirects anonymous visitors away from the tokens page', async () => {
		let thrown: unknown;
		try {
			await load({
				locals: { user: null, session: null, apiToken: null },
				setHeaders: () => {}
			} as never);
		} catch (error) {
			thrown = error;
		}
		expect(isRedirect(thrown)).toBe(true);
	});
});
