import adapter from '@sveltejs/adapter-node';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { defineConfig } from 'vitest/config';
import { sveltekit } from '@sveltejs/kit/vite';

export default defineConfig({
	plugins: [
		sveltekit({
			preprocess: vitePreprocess(),
			compilerOptions: {
				// Force runes mode for the project, except for libraries. Can be removed in Svelte 6.
				runes: true
			},
			// kit 3 removed the implicit $lib alias; keep the existing imports working.
			alias: { $lib: 'src/lib' },
			adapter: adapter(),
			// Inline the small global and route stylesheets to remove both render-blocking
			// requests from the first paint. Larger future bundles remain cacheable files.
			inlineStyleThreshold: 13_000,
			csp: {
				mode: 'nonce',
				directives: {
					'default-src': ['self'],
					'script-src': ['self'],
					'style-src': ['self', 'unsafe-inline'],
					'font-src': ['self'],
					'img-src': ['self', 'data:'],
					'connect-src': ['self'],
					'frame-ancestors': ['none'],
					'object-src': ['none'],
					'base-uri': ['self']
				}
			}
		})
	],
	ssr: {
		external: ['csv-parse']
	},
	build: {
		chunkSizeWarningLimit: 600
	},
	test: {
		expect: { requireAssertions: true },
		globalSetup: ['./src/test/vitest-global-setup.ts'],
		projects: [
			{
				extends: './vite.config.ts',
				test: {
					name: 'server',
					environment: 'node',
					include: ['src/**/*.{test,spec}.{js,ts}'],
					exclude: ['src/**/*.svelte.{test,spec}.{js,ts}']
				}
			}
		]
	}
});
