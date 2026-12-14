import adapter from '@sveltejs/adapter-node';
import { sveltekit } from '@sveltejs/kit/vite';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { defineConfig } from 'vitest/config';
import wasm from 'vite-plugin-wasm';

export default defineConfig({
	plugins: [
		// Vite 8 targets browsers with top-level `await`, so the loro-crdt wasm
		// bundle no longer needs `vite-plugin-top-level-await`.
		wasm(),
		// SvelteKit 3 reads its config from the plugin options; `svelte.config.js`
		// is no longer supported. See https://svelte.dev/docs/kit/configuration
		sveltekit({
			// Consult https://svelte.dev/docs/kit/integrations
			// for more information about preprocessors
			preprocess: vitePreprocess(),
			// See https://svelte.dev/docs/kit/adapters for other adapters.
			adapter: adapter()
		})
	],
	optimizeDeps: {
		exclude: ['loro-crdt']
	},
	test: {
		include: ['src/**/*.{test,spec}.{js,ts}']
	},
	server: {
		port: 5174
	}
});
