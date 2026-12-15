import { PUBLIC_WEBSITE_RESOURCE } from '$app/env/public';
import { getStore } from '#lib/atomic/getStore.js';
import { preloadResources } from '#lib/atomic/preloadResources.js';

// This can be false if you're using a fallback (i.e. SPA mode)
export const prerender = false;

export const load = async ({ fetch }) => {
	const store = getStore();
	store.injectFetch(fetch);

	const site = await store.getResource(PUBLIC_WEBSITE_RESOURCE);
	await preloadResources(site);
};
