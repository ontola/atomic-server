import adapter from '@sveltejs/adapter-auto';
import { sveltekit } from '@sveltejs/kit/vite';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    // SvelteKit 3 reads its config from the plugin options; `svelte.config.js`
    // is no longer supported.
    sveltekit({
      preprocess: vitePreprocess({ script: true }),
      // adapter-auto only supports some environments, see
      // https://svelte.dev/docs/kit/adapter-auto for a list.
      adapter: adapter(),
      compilerOptions: {
        runes: true,
      },
    }),
  ],
  build: {
    rollupOptions: {
      external: ['loro-crdt'],
    },
  },
  test: {
    include: ['src/**/*.{test,spec}.{js,ts}'],
  },
  server: {
    allowedHosts: ['t-1sk9qbdw.tunn.dev'],
    port: 5175,
  },
});
