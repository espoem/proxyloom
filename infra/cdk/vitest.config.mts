import { defineConfig } from 'vitest/config';

// Each test synthesizes a CDK app (and the nag test two with the full rule pack), which takes seconds on a busy runner.
export default defineConfig({ test: { include: ['test/**/*.spec.ts'], environment: 'node', testTimeout: 60_000 } });
