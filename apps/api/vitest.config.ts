import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['src/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'integration',
          include: ['test/integration/**/*.test.ts'],
          environment: 'node',
          globalSetup: ['test/helpers/postgres-global-setup.ts'],
          // Container start-up is the slow part; individual tests should stay fast.
          hookTimeout: 120_000,
          testTimeout: 30_000,
        },
      },
    ],
  },
});
