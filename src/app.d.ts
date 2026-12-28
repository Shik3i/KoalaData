import type { users, sessions } from './lib/server/db/schema';

declare global {
	namespace App {
		// interface Error {}
		interface Locals {
			user: Omit<typeof users.$inferSelect, 'passwordHash'> | null;
			session: typeof sessions.$inferSelect | null;
			/** Set only for /api/v1 requests that authenticated with a bearer API key. */
			apiToken: { id: string; name: string; prefix: string } | null;
		}
		// interface PageData {}
		// interface PageState {}
		// interface Platform {}
	}
}

export {};
