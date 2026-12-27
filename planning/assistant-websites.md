> Replaced: websites are HTML and CSS files now, see [Websites as ordinary pages](./website-pages.md). The fixed config, the search view and its runtime described below are gone.
>
> Follow-up: [Website publishing](./website-publishing.md) adds opt-in self-hosted publication. The prototype results below describe the earlier export-only slice. Managed SaaS activation remains pending.

# Assistant-authored websites: first implementation and abstraction review

Status: prototype built on `codex/assistant-website-publication` (PR #1498, still
an open draft against `feat/plugin-model`) and merged into `develop` with the
self-hosted publishing PR #1500 that was stacked on it (2026-09-17). The
validation notes below describe the prototype as it was validated on that
branch. No production deployment or domain integration.

## Product decisions from the discussion

- A top-level Website resource represents the publication in Atomic.
- Atomic Assistant designs/edits the website beside a preview. Direct document
  editing and tables/grids remain equally valid ways to edit its content.
- Existing content is referenced, not moved or duplicated into an HTML blob.
- A document can become a web page while its rich text remains editable.
- Publication freezes a selected version. Later edits remain drafts.
- Subscription status, included allowances and remaining domain capacity should
  be visible in Atomic; actual checkout happens in SaaS and returns to the site.
- Hosting and an existing Cloud Server can be reused together. Domain registration
  through a registrar reseller API is a separate lifecycle and later scope.

## Is the plugin branch enough?

**It supplies an authoring and authority foundation, not yet a complete website
runtime.** Keep its shared release/installation/host boundaries. Do not invent a
second general-purpose extension system to implement websites.

| Inspected abstraction | What it provides | Website gap / recommendation |
| --- | --- | --- |
| `create_app`, `describe_app`, `update_app` | Source-as-data, edit existing identity, run/check/repair loop. | Current create tool provisions one owned table. Websites must reference multiple existing tables/documents without taking ownership. Add website tools, retaining normal document/table tools for content. |
| `AppFrame`, `FrameBridge`, shared view protocol | Isolated UI and mediated data operations; binding to an existing table is already possible at the frame layer. | A hosted page lacks the parent Atomic session. Reuse the protocol for interactive islands with explicit bindings; do not export a logged-in iframe or signing identity. |
| `view({root, store})` | Arbitrary DOM/CSS interactions without a build step. | It produces a browser view, not indexable HTML. No static render entrypoint, route manifest, asset graph or frozen content contract. |
| Plugin release / manifest | Versioned source and requested capabilities, separate installations and grants. | Website deployment adds static artifacts plus content snapshot; it is not another installation. Catalog publication is not website publication. Schema snapshots and portability are still incomplete upstream. |
| Tables, classes and properties | Native schema and content editing without a bespoke CMS data store. | Export needs explicit rows/fields and readable relationship policies. A live query for every child can publish new private drafts unintentionally. |
| TipTap/Loro document body | Structured rich text, an existing adapter to TipTap JSON, Assistant document editing. | Existing resource node HTML is an Atomic link, not an exported card/table/form. Add a pure public renderer; fail unsupported embedded resources until explicitly mapped. |
| CSS and template configuration | Can create attractive static layouts without runtime dependencies. | A fixed document/grid layout is a bootstrap renderer, not the final design ceiling. Free page composition, media and interactive islands remain necessary. |

The existing `create_app` preference for tables is correct for CRM/task workflows.
Website requests need different routing: their layout and presentation are the
product. Adding website tools must not turn ordinary data tools into custom apps.

### Target composition

One Website workspace references content bindings, routes and a design package.
Its design package should converge on the existing extension release envelope:
add static rendering as a capability alongside a browser view, not a competing
package registry. Public snapshots are read-only input. Interactive parts hydrate
only where needed and use the shared host protocol under current user rights and
installation grants. A backend operation or form submission is never rolled back
by replacing the website files.

**Recommendation:** static HTML for initial content and navigation, optional
interactive islands for behavior. Avoid shipping the entire data-browser or one
separate server process per website. Neither a CSS-only template nor running the
current AppFrame as a whole site covers the eventual product.

## Inline editing

Replaced on 26 December 2026; see `website-pages.md`.

Final composition pass: 16 focused unit/bridge tests pass; 2 authoring browser
cases pass in 19.2 seconds and 1 standalone export browser case passes in 807ms
(all Chromium, one worker). Data-browser typecheck passes. Targeted lint has no
errors, with the existing async-preview state warning. The real Assistant tools
run against a scripted model; live-model design quality and arbitrary plugin
execution are not established by this example. No full production build/full
suite or SaaS publication was performed.
