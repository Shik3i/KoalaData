import { eq } from 'drizzle-orm';
import db from '../db';
import { apiTokens, users } from '../db/schema';
import { hashApiToken, isWellFormedApiToken } from '../api-token';
import { checkRateLimit } from '../security/limiter';
import { apiInternal, apiRateLimited, apiUnauthorized } from './http';

/**
 * Bearer authentication for /api/v1.
 *
 * Requests authenticate exclusively with "Authorization: Bearer <key>"; cookies
 * are never read. The presented key is hashed and resolved together with its
 * owner fresh from the database on every request. A key acts as its owner with
 * exactly the owner's web permissions.
 */

/** Requests a single key may make per minute. */
export const API_TOKEN_RATE_LIMIT = 120;
/** Failed authentications allowed per client IP per minute. */
export const API_FAILURE_RATE_LIMIT = 10;
const RATE_WINDOW_SECONDS = 60;
/** Bounds how often last_used_at is written per key. */
export const API_LAST_USED_INTERVAL_SECONDS = 3600;

export type ApiUser = Omit<typeof users.$inferSelect, 'passwordHash'>;

export interface ApiTokenInfo {
	id: string;
	name: string;
	prefix: string;
}

export type ApiAuthResult =
	| { ok: true; user: ApiUser; token: ApiTokenInfo }
	| { ok: false; response: Response };

/** Rate limits mirror the existing hooks: disabled in tests and on explicit opt-out. */
export function apiRateLimitsDisabled(): boolean {
	return process.env.NODE_ENV === 'test' || process.env.DISABLE_RATE_LIMIT === 'true';
}

/** Extracts the credential from an "Authorization: Bearer <key>" header. */
export function parseBearerToken(header: string | null): string | null {
	if (!header) return null;
	const parts = header.trim().split(/\s+/);
	if (parts.length !== 2 || parts[0].toLowerCase() !== 'bearer') return null;
	return parts[1];
}

export function clientAddress(event: { getClientAddress?: () => string }): string {
	try {
		return event.getClientAddress?.() || '127.0.0.1';
	} catch {
		return '127.0.0.1';
	}
}

/**
 * Consumes one failed-authentication token for the client IP and returns the
 * generic 401 (or 429 once the failure budget is exhausted).
 */
async function reject(ip: string): Promise<Response> {
	if (!apiRateLimitsDisabled()) {
		const allowed = await checkRateLimit(
			`api:auth-fail:${ip}`,
			API_FAILURE_RATE_LIMIT,
			API_FAILURE_RATE_LIMIT / RATE_WINDOW_SECONDS
		);
		if (!allowed) return apiRateLimited();
	}
	return apiUnauthorized();
}

/** Authenticates a /api/v1 request and returns the owning user and key metadata. */
export async function authenticateApiRequest(event: {
	request: Request;
	getClientAddress?: () => string;
}): Promise<ApiAuthResult> {
	const ip = clientAddress(event);
	const presented = parseBearerToken(event.request.headers.get('authorization'));
	if (!presented || !isWellFormedApiToken(presented)) {
		return { ok: false, response: await reject(ip) };
	}

	let row:
		| { token: typeof apiTokens.$inferSelect; user: typeof users.$inferSelect }
		| undefined;
	try {
		const rows = await db
			.select({ token: apiTokens, user: users })
			.from(apiTokens)
			.innerJoin(users, eq(apiTokens.userId, users.id))
			.where(eq(apiTokens.tokenHash, hashApiToken(presented)))
			.limit(1);
		row = rows[0];
	} catch (error) {
		return { ok: false, response: apiInternal(error) };
	}
	if (!row) {
		return { ok: false, response: await reject(ip) };
	}

	const { token, user } = row;
	const now = Math.floor(Date.now() / 1000);
	const expired = token.expiresAt !== null && now >= token.expiresAt;
	if (token.revokedAt !== null || expired || user.deletedAt !== null || user.status !== 'active') {
		return { ok: false, response: await reject(ip) };
	}

	if (!apiRateLimitsDisabled()) {
		const allowed = await checkRateLimit(
			`api:token:${token.id}`,
			API_TOKEN_RATE_LIMIT,
			API_TOKEN_RATE_LIMIT / RATE_WINDOW_SECONDS
		);
		if (!allowed) return { ok: false, response: apiRateLimited() };
	}

	if (token.lastUsedAt === null || now - token.lastUsedAt >= API_LAST_USED_INTERVAL_SECONDS) {
		try {
			await db.update(apiTokens).set({ lastUsedAt: now }).where(eq(apiTokens.id, token.id));
		} catch (error) {
			// A failed last_used_at write must not fail the request; the next
			// request inside the interval simply tries again.
			console.error('[API] Failed to update last_used_at:', error);
		}
	}

	const { passwordHash: _passwordHash, ...safeUser } = user;
	return {
		ok: true,
		user: safeUser,
		token: { id: token.id, name: token.name, prefix: token.tokenPrefix }
	};
}
