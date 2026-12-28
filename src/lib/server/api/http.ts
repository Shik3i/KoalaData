import { isHttpError, json } from '@sveltejs/kit';

/**
 * Response helpers shared by the /api/v1 route handlers.
 *
 * Every response is JSON with "Cache-Control: no-store" and errors use one
 * fixed envelope: { "error": { "code": "...", "message": "..." } }.
 */

export type ApiErrorCode =
	| 'unauthorized'
	| 'forbidden'
	| 'not_found'
	| 'method_not_allowed'
	| 'invalid_request'
	| 'conflict'
	| 'payload_too_large'
	| 'rate_limited'
	| 'internal';

// Error messages are deliberately generic so failed authentication never
// reveals whether a token exists, was revoked, or belongs to a disabled user.
export const API_MESSAGES = {
	unauthorized: 'Authentication required.',
	forbidden: 'You do not have permission to access this resource.',
	notFound: 'Not found.',
	methodNotAllowed: 'Method not allowed for this endpoint.',
	invalidRequest: 'The request is invalid.',
	conflict: 'The request conflicts with the current state of the resource.',
	rateLimited: 'Too many requests. Try again later.',
	internal: 'An internal error occurred.'
} as const;

export function apiJson(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return json(data, {
		status,
		headers: { 'cache-control': 'no-store', ...headers }
	});
}

export function apiError(
	status: number,
	code: ApiErrorCode,
	message: string,
	headers: Record<string, string> = {}
): Response {
	return apiJson({ error: { code, message } }, status, headers);
}

export function apiUnauthorized(): Response {
	return apiError(401, 'unauthorized', API_MESSAGES.unauthorized, { 'www-authenticate': 'Bearer' });
}

export function apiForbidden(): Response {
	return apiError(403, 'forbidden', API_MESSAGES.forbidden);
}

export function apiNotFound(message: string = API_MESSAGES.notFound): Response {
	return apiError(404, 'not_found', message);
}

export function apiInvalidRequest(message: string = API_MESSAGES.invalidRequest): Response {
	return apiError(400, 'invalid_request', message);
}

export function apiRateLimited(): Response {
	return apiError(429, 'rate_limited', API_MESSAGES.rateLimited, { 'retry-after': '60' });
}

export function apiPayloadTooLarge(message: string): Response {
	return apiError(413, 'payload_too_large', message);
}

export function apiInternal(detail?: unknown): Response {
	if (detail !== undefined) console.error('[API] Request failed:', detail);
	return apiError(500, 'internal', API_MESSAGES.internal);
}

/**
 * Converts anything a handler or the shared permission helpers throw into the
 * JSON error envelope. SvelteKit's error() is used by assertProjectAccess, so
 * its status and message are preserved for 400/403/404 responses.
 */
export function apiFailure(error: unknown): Response {
	if (isHttpError(error)) {
		const message = typeof error.body?.message === 'string' && error.body.message ? error.body.message : API_MESSAGES.invalidRequest;
		switch (error.status) {
			case 400:
				return apiError(400, 'invalid_request', message);
			case 401:
				return apiError(401, 'unauthorized', API_MESSAGES.unauthorized, { 'www-authenticate': 'Bearer' });
			case 403:
				return apiError(403, 'forbidden', API_MESSAGES.forbidden);
			case 404:
				return apiError(404, 'not_found', API_MESSAGES.notFound);
			case 409:
				return apiError(409, 'conflict', message);
			default:
				return apiError(error.status, 'invalid_request', message);
		}
	}
	return apiInternal(error);
}
