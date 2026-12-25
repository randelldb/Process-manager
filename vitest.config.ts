import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: [
      'packages/*/src/**/*.test.ts',
      'apps/server/src/**/*.test.ts',
      // Pure logic of the web app (no DOM).
      'apps/web/src/lib/**/*.test.ts',
    ],
    environment: 'node',
  },
});
