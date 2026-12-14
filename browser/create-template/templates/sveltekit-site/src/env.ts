import { defineEnvVars } from '@sveltejs/kit/env';

// The variables `create-template` writes to `.env`. Read them from
// `$app/env/public`. `static` inlines them at build time, as the old
// `$app/env/public` module did.
// See https://svelte.dev/docs/kit/environment-variables
export const variables = defineEnvVars({
	PUBLIC_ATOMIC_SERVER_URL: {
		public: true,
		static: true,
		description: 'URL of the AtomicServer that hosts the website data.'
	},
	PUBLIC_ATOMIC_DRIVE: {
		public: true,
		static: true,
		description: 'Subject of the drive that holds the website.'
	},
	PUBLIC_WEBSITE_RESOURCE: {
		public: true,
		static: true,
		description: 'Subject of the website resource to render.'
	}
});
