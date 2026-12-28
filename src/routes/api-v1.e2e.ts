import { test, expect } from '@playwright/test';

test.describe('Personal API keys and /api/v1', () => {
	test('creates a key in the account UI and authenticates API requests with it', async ({ page, request }) => {
		test.setTimeout(120000);
		const keyName = `E2E key ${Date.now()}`;

		await page.goto('/login');
		await page.fill('input[name="username"]', 'admin');
		await page.fill('input[name="password"]', 'admin_password');
		await page.click('button[type="submit"]');
		await page.waitForURL('/app');

		await page.goto('/app/account/tokens');
		await expect(page.getByRole('heading', { name: 'Create API Key' })).toBeVisible();
		await page.fill('#tokenName', keyName);
		await page.selectOption('#tokenExpiry', '30');
		await page.getByRole('button', { name: 'Create API Key' }).click();

		const tokenLocator = page.locator('.token-value');
		await expect(tokenLocator).toBeVisible();
		const token = (await tokenLocator.textContent())?.trim() || '';
		expect(token.startsWith('kda_')).toBe(true);
		await expect(page.locator('.token-reveal .alert-warning')).toContainText('will not be shown again');

		// A bearer key authenticates; the response is never cacheable.
		const me = await request.get('/api/v1/me', { headers: { authorization: `Bearer ${token}` } });
		expect(me.status()).toBe(200);
		expect(me.headers()['cache-control']).toBe('no-store');
		const meBody = await me.json();
		expect(meBody.user.username).toBe('admin');
		expect(meBody.token.name).toBe(keyName);

		// No credentials and the browser session cookie alone are both rejected.
		const anonymous = await request.get('/api/v1/me');
		expect(anonymous.status()).toBe(401);
		expect(anonymous.headers()['www-authenticate']).toBe('Bearer');
		expect((await anonymous.json()).error.code).toBe('unauthorized');
		const cookieOnly = await page.request.get('/api/v1/me');
		expect(cookieOnly.status()).toBe(401);

		// Unknown API paths answer with the JSON envelope, not an HTML error page.
		const unknown = await request.get('/api/v1/unknown', { headers: { authorization: `Bearer ${token}` } });
		expect(unknown.status()).toBe(404);
		expect((await unknown.json()).error.code).toBe('not_found');

		// The new key is listed with prefix and status; revoking it takes effect immediately.
		const row = page.locator('tbody tr', { hasText: keyName });
		await expect(row).toContainText(token.slice(0, 12));
		await expect(row).toContainText('Active');
		await row.getByRole('button', { name: 'Revoke' }).click();
		await expect(page.locator('.alert-success')).toContainText('API key revoked');
		await expect(row).toContainText('Revoked');

		const afterRevoke = await request.get('/api/v1/me', { headers: { authorization: `Bearer ${token}` } });
		expect(afterRevoke.status()).toBe(401);
	});
});
