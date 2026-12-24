{{#title Websites and a headless CMS on Atomic}}
# Websites and a headless CMS

Most websites are a copy of things that already exist somewhere else.
The team page repeats the people table, the blog repeats the documents, the project list repeats a spreadsheet.
Then the copies drift apart, and the CMS is one more system with its own logins.

I would rather publish what is already in the drive.
The content stays where you write it, with the same rights and the same history, and the website is a view on it.

## Websites in atomic.place

Search for *Website* on the *Create something new* page, or ask the assistant to build one.
A website has pages, and you build a page from documents, table rows and images that are already in your drive.
You see a preview while you work, and review a release before it goes out.

- **Publish and roll back.** Publishing makes a release, and *Website versions* lets you go back to an earlier one.
- **Download it.** *Download website* gives you the static site as a zip, to host anywhere.
- **Only what you picked is public.** A release contains the pages and files you selected, not the rest of the drive.

Publishing needs an AtomicServer with website hosting turned on: the server option `--website-origin` (or `ATOMIC_WEBSITE_ORIGIN`) names a separate origin, such as `https://sites.example.net`, and each website gets a subdomain of it.
The website is never served from the same origin as your data.

## Your drive as the content source for your own site

If you want full control over the design, treat the drive as a headless CMS.
Editors write in atomic.place; your site reads the same resources.

- [Guide: a portfolio with Astro](../astro-guide/1-index.md) builds a site from data on an AtomicServer at build time, with types generated from your ontology, collections for the blog and search.
- [`@tomic/template`](../create-template/atomic-template.md) starts a Next.js or SvelteKit site with content and blog posts.
- [`@tomic/react`](react.md) and [`@tomic/svelte`](../svelte.md) give live, editable views in the browser.

Content in more than one language is modelled either as one resource per language or, for short strings, with the `LocalizedText` datatype. See [Translations & Localization](../schema/translations.md).

## What it does not do

There is no GraphQL: your site reads resources, collections and search results.
A public website needs a public origin, so it is the one part of this page that needs a server.
