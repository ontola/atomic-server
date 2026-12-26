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

Errors (the website is broken): no `index.html`, a link to a page that does not exist, a reference to something that cannot be read or that is no table, an unknown column, a missing file.
Warnings: something that was removed, a picture without `alt`, a page without a title. In the app also: a page wider than a 390 pixel screen.

## Commands

The assistant (`create_website`, `update_website`, `describe_website`) and connected agents (`website create|update|source|check|open` in the MCP shell) do the same things and share `websiteGuide.md`.

## Progress

- [x] One Publish button, link in view, readable address
- [x] Pages: model, build, conversion of version 1, assistant tools
- [ ] Pages: page view and editing (`buildWebsite` has an edit mode, `replaceSourceText` changes one text)
- [x] Commands for connected agents (`server/src/mcp/website.rs`, see `mcp-endpoint.md`)
- [ ] atomic.place: domain, certificate, settings (atomic-saas)
