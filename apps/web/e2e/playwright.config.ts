import { defineConfig, devices } from '@playwright/test';

/**
 * End-to-end tests against the real stack: PostgreSQL and Mailpit in throwaway containers, the
 * built API and worker, and the Vite dev server (see global-setup.ts). Nothing touches the
 * developer's own database, Mailpit or ports.
 *
 * The specs share one seeded database and Mailpit's fault injection is global, so they run
 * serially in one worker; each spec uses its own customers/coupons so order does not matter.
 */
export default defineConfig({
  testDir: '.',
  globalSetup: './global-setup.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: !!process.env.CI,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: [['list'], ['html', { open: 'never', outputFolder: '../playwright-report' }]],
  outputDir: '../test-results',
  use: {
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
