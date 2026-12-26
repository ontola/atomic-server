# Websites as ordinary pages

Joep chose this design on 26 Dec 2026: an agent writes the pages, the person publishes with one click.
The old fixed config (documents, tables, sections, theme values) goes away.

## Stored form

One string property, `website/v1/design`, holds JSON:

```json
{ "version": 2, "title": "My bakery", "files": { "index.html": "…", "about/index.html": "…", "style.css": "…" }, "buildingSince": 1766750000000 }
```

- `files`: source files, only `.html` and `.css`. At most 60 files and 1 MB together. Paths follow `valid_path` in `lib/src/website.rs`, and an HTML file is always `index.html` or `<path>/index.html`.
- `buildingSince`: milliseconds, present while an agent is still working on it. Without a change for 10 minutes the page says the work stopped (as for apps). Removed by a write whose check passes.
- `title` is also the resource's name.
- Version 1 is converted when it is read, and stored as version 2 on the next write.

## References

The attributes in `websiteGuide.md` are the whole contract: `data-each` (with `data-sort`, `data-limit`, `data-where`), `data-resource`, `data-field`, `data-document`, `data-file`. A column is found by the name it shows, its shortname or its subject. Short refs (`#…`) are written out as subjects before saving.

Building a page replaces each reference with its content and removes the `data-*` attributes and subjects from what is published: a published page never holds a private identifier.

## No scripts

Pages are HTML and CSS. The build removes scripts, event handler attributes, `javascript:` addresses, frames, forms, `<base>`, `<meta http-equiv>` and anything loaded from another address, and the check reports each one.
That way the page in the app, where the person edits, is exactly what gets published.

## Checks

Errors (the website is broken): no `index.html`, a link to a page that does not exist, a reference to something that cannot be read, that is in the Trash or that is no table, an unknown column, a missing file. A row of a `data-each` that was deleted or is in the Trash is left out; one that cannot be read for another reason is an error, so that no half table goes online.
Warnings: something that was removed, a picture without `alt`, a page without a title. In the app also: a page wider than a 390 pixel screen.
Nothing is said about what gives way to a value or a document (the content of `data-field`, except on an `<a>`, and of `data-document`).

## What becomes public

The build records what it shows of the drive (`shown`): tables, resources, documents, files, and things of which only the name is shown because something links to them. A version keeps that list, without titles, in `metadata.shown`.

**Publish** is one click, except when something that the version online does not show yet

- is not in the drive of the website, or that cannot be told, or
- is on a website that someone other than the signed-in person made or changed (the creator, and the verified signers of all its commits, which a server keeps because a website has `retention: audit`), or that cannot be told. An agent signs as itself and may refer to things it cannot read.

Then a dialog lists those things first, and publishes exactly the draft that was listed (`websiteShown.ts`). The comparison is per thing: another field of a resource that is online already is not asked about.

## When it is online

A published website is served while its drive is hosted on the server, its resource exists and neither that nor a folder around it is in the Trash (`website_is_online` in `lib/src/db/website.rs`). Restoring it brings it online again. Once it is destroyed nothing is served, so there is nothing to unpublish.

## The page in the app

One bar (name, Edit, Publish / Online / Update, More) above the website, which fills the rest. A link in the site opens that page. While an agent works on it the bar says "Being built"; without anything written yet, or after 10 minutes without a change, the same screen as for apps (`AppPage/BuildingScreen.tsx`). Errors are one line with **Fix with AI**, details folded away; warnings only go to the agent that builds.

**Editing** does not depend on events inside the frame: WebKit runs no event handler in a frame without `allow-scripts`, not even one the app attached from outside.

- The page stays in its own `sandbox="allow-same-origin"` frame, so it looks exactly like the published one. Never together with `allow-scripts`.
- The app scrolls, not the frame, and has a transparent layer over it. A click is matched to an element by reading the frame's DOM.
- Typing happens in a field of the app, placed exactly over the text with invisible letters (`textTwin.ts`), and is copied to the text in the frame. A document gets the usual editor over the article, with the styles read from it (`documentStyles.ts`).
- A text is stored by `replaceSourceText`, a field by `commitWebsiteField`. Both refuse when the source no longer holds what was shown.

Rejected: the page in a shadow root (`html`, `body` and `:root` rules, viewport units, media queries, `rem` and `@font-face` work differently there, and it puts HTML of an agent in the app's own document, with only the cleaning in between), and `contenteditable` inside the frame (no key or blur events in WebKit).

## Shared cases

`websiteCases.json`, next to the guide, has small websites with the problems they should give. The vitest of `buildWebsite` and `server/src/mcp/website_tests.rs` both read it. Add a case there when a rule changes. Only rules that need no live data.

## Commands

The assistant (`create_website`, `update_website`, `describe_website`) and connected agents (`website create|update|source|check|open` in the MCP shell) do the same things and share `websiteGuide.md`.

## Progress

- [x] One Publish button, link in view, readable address
- [x] Pages: model, build, conversion of version 1, assistant tools
- [x] Pages: page view and editing
- [x] Commands for connected agents (`server/src/mcp/website.rs`, see `mcp-endpoint.md`)
- [ ] atomic.place: domain, certificate, settings (atomic-saas)
