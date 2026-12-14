import { defineConfig } from 'vitest/config';
import tsconfigPaths from 'vite-tsconfig-paths';
import { SAFE_TEST_ENV } from './test/support/test-env.js';

export default defineConfig({
  plugins: [tsconfigPaths()],
  test: {
    globals: true,
    root: './',
    include: ['test/integration/**/*.e2e-spec.ts'],
    env: {
      // Every file registers its accounts from one address, far past the
      // limits; the files that test the limits switch them back on.
      RATE_LIMITS: 'false',
      ...SAFE_TEST_ENV,
    },
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
