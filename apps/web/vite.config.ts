import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';

export default defineConfig(({ mode }) => {
  // The API's PORT, from the repo-root .env (or the environment): one setting for both.
  const repoRoot = decodeURIComponent(new URL('../..', import.meta.url).pathname);
  const env = loadEnv(mode, repoRoot, '');
  const apiPort = env.PORT ?? '3000';
  return {
    plugins: [react()],
    // Vitest unit tests live next to the code; Playwright specs in e2e/ run separately.
    test: { include: ['src/**/*.test.ts'] },
    server: {
      port: 5173,
      strictPort: true,
      // Same-origin API calls in development; the API serves its routes under /api.
      proxy: { '/api': `http://127.0.0.1:${apiPort}` },
    },
  };
});
