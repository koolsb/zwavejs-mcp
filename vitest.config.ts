import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    setupFiles: ['./tests/setup.ts'],
    // Each file gets its own module registry so client/server state resets cleanly
    isolate: true,
  },
});
