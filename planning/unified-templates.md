# One template model, multiple entry points

Status, 2026-12-23: templates built into the app are done. What is left is a
portable format, for templates that come from somewhere else.

## What there is

- **Starters** fill an empty drive, in place: Student (with Flashcards), Household
  (with a Week menu that fills the groceries), Freelancer (linked tables, a
  dashboard), Team and Event (an RSVP form, and a check-in for at the door). A
  starter is a function returning parts that refer to each other by key, made by the
  builders the app itself uses. How to write one:
  `browser/data-browser/src/chunks/Templates/README.md`.
- **Table templates** (`tableTemplates()`) are columns and views, for the New table
  dialog, the assistant and the starters. See `table-templates-and-mini-apps.md`.
- Both are in the language of the app at the moment something is made.
- **The assistant** makes tables, documents and apps with its own tools. An empty
  drive has a button that opens it.
- **The website content** (`/app/new?template=website`) is what
  `npm create @tomic/template` builds on. It has no card: everybody else makes a
  website with the website builder.

Decided by the owner: starters only fill an empty drive; a new drive asks no
questions and shows no gallery or preview.

A template id or version is not recorded on what it makes: `recordCatalogProvenance`
fits only releases with a URL and an integrity hash, and would list the result as an
installed catalog app.

## Open

- [ ] An app the server has no key for gets one at its first write
      (`missingAppKey.ts`), but only from somebody who may also write the drive: its
      identity lives in a folder there. Others keep the server's refusal until then.
- [ ] A starter that fails halfway leaves the parts it made. There is no resume and
      no rollback, and the drive is no longer empty, so the starters are gone.
- [ ] The names of an app's own parts ("Source", "Data", "App identities") and of a
      drive's ontology come from `@tomic/lib` and are English in every language.
- [ ] A portable format, below.

## A portable format (proposal)

A template as a reusable resource graph, exported from one drive and added to
another. The manifest contains:

- Identity and version, publisher and license, localized title, description and icon.
- Stable template-local keys, declared roots, and references to exact versions of
  other templates.
- Structure: schema bindings, tables, views, folders and documents, with the sample
  content as a separate layer.
- Pinned schema dependencies and required application capabilities.

No React components, secrets, credentials or permission grants. An app or plugin in
it is a separate dependency that asks for its own rights, never installed silently.

Instantiating it goes `resolve -> validate -> plan -> review -> instantiate ->
record provenance`:

- Resolve dependencies and check capabilities before the first write.
- Allocate fresh IDs, then remap internal references: parent links, view bindings,
  references in documents. Handle cycles explicitly.
- Keep references to shared schema definitions; never clone or change a shared
  Property to customize one template.
- Rights come from the current actor and destination. The author of a template
  acquires none.
- Record the release and a map from local key to subject. A retry resumes the same
  operation; adding another copy allocates a new instance.
- An update never overwrites user edits.

`website-templates.md` has the rules for remapping and applying twice;
`schema-catalog.md` keeps shared definitions apart from listings and instances.

Not settled: table specs versus fully materialized resource graphs, export and
remapping of Loro documents, and how releases are addressed.
