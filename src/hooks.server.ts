import { initDb } from '$lib/server/db/setup';
import { cleanupExpiredSessions, validateSession, invalidateSession } from '$lib/server/auth';
import { checkRateLimit } from '$lib/server/security/limiter';
import { redirect } from '@sveltejs/kit';
import type { Handle, HandleServerError } from '@sveltejs/kit/hooks';
import { cleanupExpiredDrafts } from '$lib/server/csv/pipeline';
import { authenticateApiRequest } from '$lib/server/api/auth';
import { apiError, API_MESSAGES } from '$lib/server/api/http';
import { db } from '$lib/server/db';
import { rateLimitRecords } from '$lib/server/db/schema';
import { lte } from 'drizzle-orm';

async function cleanupExpiredLimiters() {
	const oneDayAgo = Math.floor(Date.now() / 1000) - (24 * 60 * 60);
	try {
		await db.delete(rateLimitRecords).where(lte(rateLimitRecords.lastUpdated, oneDayAgo));
	} catch (e) {
		console.error('[Rate Limit Cleanup] Cleanup failed:', e);
	}
}

// Initialize the database on server startup
export async function init() {
	await initDb();
	await cleanupExpiredDrafts();
	await cleanupExpiredSessions();
	await cleanupExpiredLimiters();
	const cleanupTimer = setInterval(() => {
		cleanupExpiredDrafts().catch((error) => console.error('[Draft Cleanup] Scheduled cleanup failed:', error));
		cleanupExpiredSessions().catch((error) => console.error('[Session Cleanup] Scheduled cleanup failed:', error));
		cleanupExpiredLimiters().catch((error) => console.error('[Rate Limit Cleanup] Scheduled cleanup failed:', error));
	}, 15 * 60 * 1000);
	cleanupTimer.unref();
}

function applySecurityHeaders(response: Response, pathname: string): Response {
	response.headers.set('X-Frame-Options', 'DENY');
	response.headers.set('X-Content-Type-Options', 'nosniff');
	response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
	response.headers.set('Permissions-Policy', 'camera=(), geolocation=(), microphone=()');
	response.headers.set('Cross-Origin-Opener-Policy', 'same-origin');
	if (
		pathname.startsWith('/app') ||
		pathname.startsWith('/admin') ||
		pathname.startsWith('/demo') ||
		pathname === '/login' ||
		pathname === '/register'
	) {
		response.headers.set('X-Robots-Tag', 'noindex, nofollow');
	}
	return response;
}

export const handle: Handle = async ({ event, resolve }) => {
	const pathname = event.url.pathname;

	// /api/v1 runs outside the web session chain: it never reads cookies, never
	// applies CSRF/redirects, and authenticates solely with a bearer API key.
	if (pathname === '/api/v1' || pathname.startsWith('/api/v1/')) {
		event.locals.user = null;
		event.locals.session = null;
		event.locals.apiToken = null;
		const auth = await authenticateApiRequest(event);
		if (!auth.ok) {
			return applySecurityHeaders(auth.response, pathname);
		}
		event.locals.user = auth.user;
		event.locals.apiToken = auth.token;
		const response = await resolve(event);
		// SvelteKit answers an exported-path method mismatch with a plain-text 405;
		// keep the API contract JSON-only.
		if (response.status === 405) {
			return applySecurityHeaders(
				apiError(405, 'method_not_allowed', API_MESSAGES.methodNotAllowed),
				pathname
			);
		}
		return applySecurityHeaders(response, pathname);
	}

	// Immediate rejection of bot/scanning traffic to avoid cluttering console logs
	if (pathname === '/' && event.request.method === 'POST') {
		return new Response('Method Not Allowed', { status: 405 });
	}

	const isScanner = 
		pathname.endsWith('.env') ||
		pathname.includes('.env.') ||
		pathname.endsWith('.sql') ||
		pathname.endsWith('.yml') ||
		pathname.endsWith('.yaml') ||
		pathname.endsWith('.log') ||
		pathname.endsWith('.key') ||
		pathname.endsWith('.pwd') ||
		pathname.endsWith('.php') ||
		(pathname.endsWith('.xml') && pathname !== '/sitemap.xml') ||
		pathname.endsWith('.git/HEAD') ||
		pathname.endsWith('.svn/wc.db') ||
		pathname.startsWith('/wp-admin') ||
		pathname.startsWith('/wp-content') ||
		pathname.startsWith('/wp-includes') ||
		pathname.startsWith('/actuator/') ||
		pathname.startsWith('/_vti_pvt') ||
		pathname === '/.npmrc' ||
		pathname === '/.bash_history' ||
		pathname === '/.ssh/id_rsa' ||
		pathname === '/.ssh/id_ed25519' ||
		pathname === '/.ssh/id_ecdsa';

	if (isScanner) {
		return new Response('Not Found', { status: 404 });
	}

	const clientIp = event.getClientAddress ? event.getClientAddress() : '127.0.0.1';

	// 1. Rate Limiting check
	const isTestEnvironment = process.env.NODE_ENV === 'test';
	const disableRateLimit = isTestEnvironment || process.env.DISABLE_RATE_LIMIT === 'true';
	if (!disableRateLimit) {
		if (pathname === '/login' && event.request.method === 'POST') {
			const allowed = await checkRateLimit(`ip:${clientIp}:login`, 5, 5 / (15 * 60)); // 5 attempts per 15 mins
			if (!allowed) {
				return new Response(JSON.stringify({ error: 'Too many login attempts. Please wait 15 minutes.' }), {
					status: 429,
					headers: { 'Content-Type': 'application/json' }
				});
			}
		} else if (pathname === '/register' && event.request.method === 'POST') {
			const allowed = await checkRateLimit(`ip:${clientIp}:register`, 5, 5 / (15 * 60)); // 5 registrations per 15 mins
			if (!allowed) {
				return new Response(JSON.stringify({ error: 'Too many registration attempts. Please wait 15 minutes.' }), {
					status: 429,
					headers: { 'Content-Type': 'application/json' }
				});
			}
		} else if (pathname.endsWith('/imports') && event.request.method === 'POST') {
			// Rate limit uploads per IP as well
			const allowed = await checkRateLimit(`ip:${clientIp}:upload`, 10, 10 / 3600); // 10 uploads per hour
			if (!allowed) {
				return new Response(JSON.stringify({ error: 'Too many uploads. Please wait.' }), {
					status: 429,
					headers: { 'Content-Type': 'application/json' }
				});
			}
		}
	}

	// 2. Session Validation
	const sessionToken = event.cookies.get('session');
	event.locals.user = null;
	event.locals.session = null;
	event.locals.apiToken = null;

	if (sessionToken) {
		const { session, user } = await validateSession(sessionToken);
		if (session && user) {
			if (user.status === 'banned' || user.status === 'deleted') {
				// Immediately revoke session
				await invalidateSession(session.id);
				event.cookies.delete('session', { path: '/' });
			} else {
				event.locals.user = user;
				event.locals.session = session;
			}
		} else {
			// Clear invalid cookie
			event.cookies.delete('session', { path: '/' });
		}
	}

	// 3. Authorization Boundaries
	if (pathname.startsWith('/app')) {
		if (!event.locals.user) {
			throw redirect(302, `/login?redirectTo=${encodeURIComponent(pathname)}`);
		}
		if (event.locals.user.status === 'pending') {
			throw redirect(302, '/login?error=pending_approval');
		}
		// Enforce password change requirement (seeded E2E users are the only exception).
		if (event.locals.user.forcePasswordChange === 1 && !isTestEnvironment && pathname !== '/app/account/security' && !pathname.includes('/login?/logout')) {
			throw redirect(302, '/app/account/security?error=password_change_required');
		}
	}

	if (pathname.startsWith('/admin')) {
		if (!event.locals.user || event.locals.user.role !== 'admin') {
			throw redirect(302, '/login?error=admin_required');
		}
		if (event.locals.user.status === 'pending') {
			throw redirect(302, '/login?error=pending_approval');
		}
		// Enforce password change requirement for admin paths as well.
		if (event.locals.user.forcePasswordChange === 1 && !isTestEnvironment) {
			throw redirect(302, '/app/account/security?error=password_change_required');
		}
	}

	const response = await resolve(event);
	return applySecurityHeaders(response, pathname);
};

export const handleError: HandleServerError = ({ error, event }) => {
	// Silence expected HTTP errors like 404/405 to avoid flooding logs
	if (error && typeof error === 'object' && 'status' in error) {
		const status = (error as any).status;
		if (status === 404 || status === 405) {
			return;
		}
	}

	// Silence form action missing method errors for non-existent page endpoints
	const message = error instanceof Error ? error.message : String(error);
	if (message.includes('No form actions exist') || message.includes('POST method not allowed')) {
		return;
	}

	// Log genuine unexpected errors
	console.error('[Unexpected Server Error]', error);
};
