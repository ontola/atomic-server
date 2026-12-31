import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/** Needs a built `target/debug/atomic-server`, as browser/lib's do. */
export default defineConfig({
  resolve: {
    alias: {
      // The source, so the library need not be built first.
      '@tomic/lib': fileURLToPath(
        new URL('../lib/src/index.ts', import.meta.url),
      ),
    },
  },
  test: {
    include: ['tests/**/*.integration.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
