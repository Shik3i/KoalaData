import crypto from 'crypto';

/**
 * Personal API key format, hashing, and expiry helpers.
 *
 * A key is "kda_" followed by 32 random bytes encoded with unpadded base64url.
 * Only its SHA-256 hex hash is stored; the leading characters are kept as a
 * display prefix so owners can recognize a key in the account UI.
 */

export const API_TOKEN_SCHEME = 'kda_';
export const API_TOKEN_DISPLAY_PREFIX_LENGTH = 12;
export const API_TOKEN_MAX_NAME_LENGTH = 100;
/** Bounds non-revoked keys per account so the table and account page stay small. */
export const API_TOKEN_MAX_ACTIVE_PER_USER = 20;
export const API_TOKEN_DEFAULT_EXPIRY_DAYS = 365;

const RANDOM_BYTES = 32;
const ENCODED_LENGTH = 43; // ceil(32 * 8 / 6) unpadded base64url characters

/** Returns a new random API key in plaintext form. */
export function generateApiToken(): string {
	return API_TOKEN_SCHEME + crypto.randomBytes(RANDOM_BYTES).toString('base64url');
}

/** Returns the SHA-256 hex digest stored in the database. */
export function hashApiToken(token: string): string {
	return crypto.createHash('sha256').update(token).digest('hex');
}

/** Returns the leading characters shown in listings and logs. */
export function apiTokenDisplayPrefix(token: string): string {
	if (token.length <= API_TOKEN_DISPLAY_PREFIX_LENGTH) return token;
	return token.slice(0, API_TOKEN_DISPLAY_PREFIX_LENGTH);
}

/** Reports whether value has the exact shape produced by generateApiToken. */
export function isWellFormedApiToken(token: string): boolean {
	if (!token.startsWith(API_TOKEN_SCHEME)) return false;
	if (token.length !== API_TOKEN_SCHEME.length + ENCODED_LENGTH) return false;
	return /^[A-Za-z0-9_-]+$/.test(token.slice(API_TOKEN_SCHEME.length));
}

/**
 * Maps the expires_in selection to days; 0 means "never". Unknown or missing
 * values fall back to the documented 365-day default.
 */
export function resolveApiTokenExpiryDays(value: string | null | undefined): number {
	switch (value) {
		case '30':
			return 30;
		case '90':
			return 90;
		case '365':
			return API_TOKEN_DEFAULT_EXPIRY_DAYS;
		case 'never':
			return 0;
		default:
			return API_TOKEN_DEFAULT_EXPIRY_DAYS;
	}
}

export type ApiTokenStatus = 'active' | 'revoked' | 'expired';

/** Derives the display status of a key row at the given unix-second time. */
export function apiTokenStatus(
	token: { expiresAt: number | null; revokedAt: number | null },
	nowSeconds: number
): ApiTokenStatus {
	if (token.revokedAt !== null) return 'revoked';
	if (token.expiresAt !== null && nowSeconds >= token.expiresAt) return 'expired';
	return 'active';
}
