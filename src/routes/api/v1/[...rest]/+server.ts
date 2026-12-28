import { apiNotFound } from '$lib/server/api/http';
import type { RequestHandler } from './$types';

/**
 * Unknown /api/v1 paths answer with the JSON error envelope instead of the
 * HTML error page.
 */
export const GET: RequestHandler = () => apiNotFound();
export const POST: RequestHandler = () => apiNotFound();
export const PUT: RequestHandler = () => apiNotFound();
export const PATCH: RequestHandler = () => apiNotFound();
export const DELETE: RequestHandler = () => apiNotFound();
