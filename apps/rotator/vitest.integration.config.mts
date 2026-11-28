import { defineConfig } from 'vitest/config';

export default defineConfig(() => ({
	root: import.meta.dirname,
	cacheDir: '../../node_modules/.vite/apps/rotator-integration',
	test: {
		name: 'rotator-integration',
		watch: false,
		globals: true,
		environment: 'node',
		include: ['{src,tests}/**/*.integration.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}'],
		testTimeout: 60_000,
		hookTimeout: 120_000,
		reporters: ['default'],
	},
}));
