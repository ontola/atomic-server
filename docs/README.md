![Atomic Data](src/assets/atomic_data_logo_stroke.svg)

# Atomic docs

_Atomic Sync is a local-first data layer for apps: storage, identity, permissions and sync in one library._

This folder holds the book published at [docs.atomicdata.dev](https://docs.atomicdata.dev).
It covers three things:

- **Atomic Sync**, the sync engine and how to build an app on it.
- **Atomic Data**, the open format that Atomic Sync speaks (the specification).
- **atomic.place**, the workspace app built on both.

The implementations live in this same repository: `lib/` (Rust), `browser/lib` (`@tomic/lib`) and `server/` (AtomicServer).
Discuss the specification in this repository's [issue tracker](https://github.com/ontola/atomic-server/issues).

## Running locally

You can run it locally using [mdBook](https://github.com/rust-lang/mdBook)

```sh
# This requires Rust and Cargo. The versions are the ones CI pins.
cargo install mdbook --version 0.5.4 --locked
# Checks for broken links in your markdown.
cargo install mdbook-linkcheck --version 0.7.7 --locked
# Serve at localhost:3000, updates when files change.
mdbook serve
```

## What the build adds

`mdbook build` makes the HTML.
`python3 scripts/postbuild.py` then adds what mdBook does not make:

- `sitemap.xml` and `robots.txt`;
- a description and a canonical link per page (the description is the page's first paragraph);
- a markdown copy of every page next to its HTML (`sync.html` and `sync.md`);
- `llms.txt`, the curated index for language models, from `src/llms.txt`;
- `llms-full.txt`, the builder path as one file (the list is `FULL_PAGES` in the script).

CI runs both. The address the docs are served at is one constant, `SITE_URL`, at the top of the script.

When you add a page that an app builder needs, add it to `src/llms.txt`, and to `FULL_PAGES` if an agent should read it in full.

## Publishing

The live docs publish from a green `develop` run, the same commit production runs.
Other branches get a Netlify preview URL when CI is dispatched on them. See `CONTRIBUTING.md`.

## Contributing

Add an issue or open a PR!
All thoughts are welcome.
Also, check out the [Discord](https://discord.gg/a72Rv2P).
