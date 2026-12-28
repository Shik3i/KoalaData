import crypto from 'crypto';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { apiTokens } from '$lib/server/db/schema';
import { logAuditEvent } from '$lib/server/audit';
import {
	API_TOKEN_MAX_ACTIVE_PER_USER,
	API_TOKEN_MAX_NAME_LENGTH,
	apiTokenDisplayPrefix,
	apiTokenStatus,
	generateApiToken,
	hashApiToken,
	resolveApiTokenExpiryDays
} from '$lib/server/api-token';
import { fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';

function clientIp(getClientAddress: () => string): string {
	try {
		return getClientAddress() || '127.0.0.1';
	} catch {
		return '127.0.0.1';
	}
}

export const load: PageServerLoad = async ({ locals, setHeaders }) => {
	if (!locals.user) throw redirect(302, '/login');
	// The create response carries a plaintext credential once; never let a
	// browser or intermediary cache this page.
	setHeaders({ 'cache-control': 'no-store' });

	const rows = await db
		.select()
		.from(apiTokens)
		.where(eq(apiTokens.userId, locals.user.id))
		.orderBy(desc(apiTokens.createdAt), desc(apiTokens.id));
	const now = Math.floor(Date.now() / 1000);

	return {
		maxActiveKeys: API_TOKEN_MAX_ACTIVE_PER_USER,
		tokens: rows.map((token) => ({
			// tokenHash is deliberately never sent to the page.
			id: token.id,
			name: token.name,
			prefix: token.tokenPrefix,
			createdAt: token.createdAt,
			expiresAt: token.expiresAt,
			lastUsedAt: token.lastUsedAt,
			revokedAt: token.revokedAt,
			status: apiTokenStatus(token, now)
		}))
	};
};

export const actions: Actions = {
	createToken: async ({ request, locals, getClientAddress }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });

		const data = await request.formData();
		const name = data.get('name')?.toString().trim() || '';
		if (!name || [...name].length > API_TOKEN_MAX_NAME_LENGTH) {
			return fail(400, { error: `Key name must be between 1 and ${API_TOKEN_MAX_NAME_LENGTH} characters.` });
		}

		const activeKeys = await db
			.select({ id: apiTokens.id })
			.from(apiTokens)
			.where(and(eq(apiTokens.userId, locals.user.id), isNull(apiTokens.revokedAt)));
		if (activeKeys.length >= API_TOKEN_MAX_ACTIVE_PER_USER) {
			return fail(400, {
				error: `You can have at most ${API_TOKEN_MAX_ACTIVE_PER_USER} active API keys. Revoke one before creating another.`
			});
		}

		// The plaintext key is returned exactly once in this action result; it is
		// never stored, logged, or redirected anywhere — only its hash is kept.
		const plaintext = generateApiToken();
		const now = Math.floor(Date.now() / 1000);
		const expiryDays = resolveApiTokenExpiryDays(data.get('expires_in')?.toString());
		const expiresAt = expiryDays > 0 ? now + expiryDays * 24 * 60 * 60 : null;
		const tokenId = crypto.randomUUID();
		const userId = locals.user.id;

		// Re-check the active-key cap inside the insert transaction so two
		// concurrent create requests cannot both slip past the limit.
		let limitReached = false;
		try {
			db.transaction((tx) => {
				const active = tx
					.select({ id: apiTokens.id })
					.from(apiTokens)
					.where(and(eq(apiTokens.userId, userId), isNull(apiTokens.revokedAt)))
					.all();
				if (active.length >= API_TOKEN_MAX_ACTIVE_PER_USER) {
					limitReached = true;
					return;
				}
				tx.insert(apiTokens)
					.values({
						id: tokenId,
						userId,
						name,
						tokenHash: hashApiToken(plaintext),
						tokenPrefix: apiTokenDisplayPrefix(plaintext),
						createdAt: now,
						expiresAt
					})
					.run();
			});
		} catch (error) {
			console.error('[API Tokens] Creating a key failed:', error);
			return fail(500, { error: 'Could not create the API key. Please try again.' });
		}
		if (limitReached) {
			return fail(400, {
				error: `You can have at most ${API_TOKEN_MAX_ACTIVE_PER_USER} active API keys. Revoke one before creating another.`
			});
		}

		await logAuditEvent(
			locals.user.id,
			locals.user.username,
			'api_token_created',
			'api_token',
			tokenId,
			{ name, expires_at: expiresAt },
			clientIp(getClientAddress)
		);

		return {
			success: 'API key created. Copy it now — it will not be shown again.',
			token: plaintext
		};
	},

	revokeToken: async ({ request, locals, getClientAddress }) => {
		if (!locals.user) return fail(401, { error: 'Unauthorized' });

		const data = await request.formData();
		const tokenId = data.get('tokenId')?.toString() || '';
		const rows = await db
			.select()
			.from(apiTokens)
			.where(and(eq(apiTokens.id, tokenId), eq(apiTokens.userId, locals.user.id)))
			.limit(1);
		if (rows.length === 0) return fail(404, { error: 'API key not found.' });

		const token = rows[0];
		if (token.revokedAt === null) {
			await db
				.update(apiTokens)
				.set({ revokedAt: Math.floor(Date.now() / 1000) })
				.where(and(eq(apiTokens.id, tokenId), eq(apiTokens.userId, locals.user.id)));
			await logAuditEvent(
				locals.user.id,
				locals.user.username,
				'api_token_revoked',
				'api_token',
				tokenId,
				{ name: token.name, expires_at: token.expiresAt },
				clientIp(getClientAddress)
			);
		}

		return { success: 'API key revoked.' };
	}
};
