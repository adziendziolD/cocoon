import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/src/**/*.test.ts', 'images/egress-proxy/*.test.mjs'],
    // Web: only pure modules (lib/) run here, without a browser.
    exclude: ['**/node_modules/**', 'packages/web/src/!(lib)/**'],
    environment: 'node',
    // Unit tests only: no Docker, network or running server.
    testTimeout: 5000,
  },
});
