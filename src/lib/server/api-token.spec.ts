import { describe, expect, it } from 'vitest';
import {
	API_TOKEN_DISPLAY_PREFIX_LENGTH,
	API_TOKEN_DEFAULT_EXPIRY_DAYS,
	API_TOKEN_MAX_NAME_LENGTH,
	apiTokenDisplayPrefix,
	apiTokenStatus,
	generateApiToken,
	hashApiToken,
	isWellFormedApiToken,
	resolveApiTokenExpiryDays
} from './api-token';

describe('API token helpers', () => {
	it('generates well-formed, unique keys with the kda_ scheme', () => {
		const first = generateApiToken();
		const second = generateApiToken();

		expect(first.startsWith('kda_')).toBe(true);
		expect(first).toHaveLength(4 + 43);
		expect(isWellFormedApiToken(first)).toBe(true);
		expect(first).not.toBe(second);
		expect(isWellFormedApiToken(second)).toBe(true);
	});

	it('hashes keys to a stable SHA-256 hex digest', () => {
		const token = 'kda_example_token_value';
		const hash = hashApiToken(token);

		expect(hash).toMatch(/^[0-9a-f]{64}$/);
		expect(hashApiToken(token)).toBe(hash);
		expect(hashApiToken(`${token}x`)).not.toBe(hash);
		expect(hash).not.toContain(token);
	});

	it('keeps a short display prefix that does not reveal the key', () => {
		const token = generateApiToken();
		const prefix = apiTokenDisplayPrefix(token);

		expect(prefix).toHaveLength(API_TOKEN_DISPLAY_PREFIX_LENGTH);
		expect(token.startsWith(prefix)).toBe(true);
		expect(prefix).not.toBe(token);
	});

	it('rejects tokens that do not match the generated shape', () => {
		const token = generateApiToken();
		expect(isWellFormedApiToken('')).toBe(false);
		expect(isWellFormedApiToken('kby_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')).toBe(false);
		expect(isWellFormedApiToken(token.slice(0, -1))).toBe(false);
		expect(isWellFormedApiToken(`${token}A`)).toBe(false);
		expect(isWellFormedApiToken(`${token.slice(0, -1)}+`)).toBe(false);
		expect(isWellFormedApiToken(` ${token}`)).toBe(false);
	});

	it('maps expiry selections to days with a 365-day default', () => {
		expect(resolveApiTokenExpiryDays('30')).toBe(30);
		expect(resolveApiTokenExpiryDays('90')).toBe(90);
		expect(resolveApiTokenExpiryDays('365')).toBe(365);
		expect(resolveApiTokenExpiryDays('never')).toBe(0);
		expect(resolveApiTokenExpiryDays(undefined)).toBe(API_TOKEN_DEFAULT_EXPIRY_DAYS);
		expect(resolveApiTokenExpiryDays(null)).toBe(API_TOKEN_DEFAULT_EXPIRY_DAYS);
		expect(resolveApiTokenExpiryDays('7')).toBe(API_TOKEN_DEFAULT_EXPIRY_DAYS);
	});

	it('derives active, expired, and revoked status', () => {
		const now = 1_800_000_000;
		expect(apiTokenStatus({ expiresAt: null, revokedAt: null }, now)).toBe('active');
		expect(apiTokenStatus({ expiresAt: now + 60, revokedAt: null }, now)).toBe('active');
		expect(apiTokenStatus({ expiresAt: now, revokedAt: null }, now)).toBe('expired');
		expect(apiTokenStatus({ expiresAt: now - 1, revokedAt: null }, now)).toBe('expired');
		expect(apiTokenStatus({ expiresAt: null, revokedAt: now }, now)).toBe('revoked');
		expect(apiTokenStatus({ expiresAt: now - 1, revokedAt: now }, now)).toBe('revoked');
	});

	it('bounds key names to 100 characters', () => {
		expect(API_TOKEN_MAX_NAME_LENGTH).toBe(100);
	});
});
