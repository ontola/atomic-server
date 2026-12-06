#!/usr/bin/env python3
"""Adds what mdBook does not make to a built book: a sitemap, robots.txt,
llms.txt, llms-full.txt, a markdown copy of every page, and a description and
canonical link per page.

Run after `mdbook build`, from the `docs` folder:

    mdbook build && python3 scripts/postbuild.py

Standard library only, so it runs in the Rust image that builds the docs.
It fails loudly: a page listed in `llms.txt` or `FULL_PAGES` that does not
exist stops the build instead of publishing a dead link.
"""

from __future__ import annotations

import html
import re
import sys
from pathlib import Path

# The one place that says where the docs are served. Canonical links, the
# sitemap, robots.txt and llms.txt all take it from here.
SITE_URL = "https://docs.atomicdata.dev"

DOCS = Path(__file__).resolve().parent.parent
SRC = DOCS / "src"
BUILD = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else DOCS / "build"

# Pages mdBook makes that are not chapters of their own.
SKIP_HTML = {"404.html", "print.html", "toc.html"}

# The builder path, in reading order, concatenated into llms-full.txt: what an
# agent needs to build an app, and nothing about the atomic.place app itself.
FULL_PAGES = [
    "atomic-sync/building-on-the-sync-engine.md",
    "atomic-sync/build-with-a-coding-agent.md",
    "local-first-guide/1-index.md",
    "local-first-guide/2-identity.md",
    "local-first-guide/3-store-and-drive.md",
    "local-first-guide/4-persist.md",
    "local-first-guide/5-sync-server.md",
    "local-first-guide/6-phone.md",
    "local-first-guide/7-design-decisions.md",
    "js-lib/store.md",
    "js-lib/agent.md",
    "js-lib/resource.md",
    "js-lib/collection.md",
    "atomic-sync/overview.md",
    "atomic-sync/coming-from-older-atomic-data.md",
    "when-to-use.md",
]

DESCRIPTION_LENGTH = 160


def fail(message: str) -> None:
    sys.exit(f"postbuild: {message}")


def summary_pages() -> list[str]:
    """Chapter paths in the order of the table of contents, without repeats."""
    seen: list[str] = []
    for target in re.findall(r"\]\(([^)#]+\.md)\)", (SRC / "SUMMARY.md").read_text()):
        if target not in seen:
            seen.append(target)
    return seen


def page_url(md_path: str, first: str) -> str:
    """The first chapter is also served as the site root; that is its address."""
    if md_path == first:
        return f"{SITE_URL}/"
    return f"{SITE_URL}/{md_path[:-3]}.html"


def clean_markdown(text: str) -> str:
    """Page source as plain markdown: no mdBook directives, and each inline
    diagram replaced by the description it carries for screen readers."""

    def diagram(match: re.Match[str]) -> str:
        desc = re.search(r"<desc[^>]*>(.*?)</desc>", match.group(0), re.S)
        if not desc:
            return ""
        words = " ".join(html.unescape(desc.group(1)).split())
        return f"_Diagram: {words}_"

    text = re.sub(
        r'<div class="atomic-diagram">.*?</div>', diagram, text, flags=re.S
    )
    text = re.sub(r"^\{\{#(title|include)[^}]*\}\}\n?", "", text, flags=re.M)
    text = re.sub(r"<!--.*?-->", "", text, flags=re.S)
    return re.sub(r"\n{3,}", "\n\n", text).strip() + "\n"


def first_paragraph(page: str) -> str | None:
    """The first real paragraph of a built page, as plain text."""
    main = re.search(r"<main>(.*?)</main>", page, re.S)
    if not main:
        return None
    for paragraph in re.findall(r"<p>(.*?)</p>", main.group(1), re.S):
        text = " ".join(html.unescape(re.sub(r"<[^>]+>", "", paragraph)).split())
        if len(text) >= 40:
            return text
    return None


def shorten(text: str) -> str:
    if len(text) <= DESCRIPTION_LENGTH:
        return text
    cut = text[:DESCRIPTION_LENGTH].rsplit(" ", 1)[0].rstrip(",;:")
    return cut + "…"


def set_head(path: Path, url: str) -> bool:
    """Gives one built page its own description and a canonical link. Returns
    whether a description of its own was found."""
    page = path.read_text()
    # Running twice on one build must not stack canonical links.
    page = re.sub(r'\n\s*<link rel="canonical" href="[^"]*">', "", page)
    description = first_paragraph(page)
    canonical = f'<link rel="canonical" href="{html.escape(url, quote=True)}">'
    found = description is not None

    def replace(match: re.Match[str]) -> str:
        if description is None:
            return f"{match.group(0)}\n        {canonical}"
        content = html.escape(shorten(description), quote=True)
        return (
            f'<meta name="description" content="{content}">\n'
            f"        {canonical}"
        )

    page, count = re.subn(
        r'<meta name="description" content="[^"]*">', replace, page, count=1
    )
    if count != 1:
        fail(f"{path} has no description meta tag to replace")
    path.write_text(page)
    return found


def main() -> None:
    if not BUILD.is_dir():
        fail(f"{BUILD} does not exist; run `mdbook build` first")

    pages = summary_pages()
    first = pages[0]
    missing = [p for p in pages if not (BUILD / f"{p[:-3]}.html").is_file()]
    if missing:
        fail(f"pages in SUMMARY.md that were not built: {missing}")

    # Descriptions and canonical links.
    without_description = []
    for md_path in pages:
        built = BUILD / f"{md_path[:-3]}.html"
        if not set_head(built, page_url(md_path, first)):
            without_description.append(md_path)
    set_head(BUILD / "index.html", f"{SITE_URL}/")

    # A markdown copy of every page, next to its HTML.
    for md_path in pages:
        target = BUILD / md_path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(clean_markdown((SRC / md_path).read_text()))

    # sitemap.xml and robots.txt.
    urls = "\n".join(
        f"  <url><loc>{html.escape(page_url(p, first))}</loc></url>" for p in pages
    )
    (BUILD / "sitemap.xml").write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
        f"{urls}\n</urlset>\n"
    )
    (BUILD / "robots.txt").write_text(
        f"User-agent: *\nAllow: /\n\nSitemap: {SITE_URL}/sitemap.xml\n"
    )

    # llms-full.txt: the builder path as one file.
    parts = []
    for md_path in FULL_PAGES:
        if md_path not in pages:
            fail(f"FULL_PAGES lists {md_path}, which is not in SUMMARY.md")
        parts.append(
            f"<!-- {page_url(md_path, first)} -->\n\n"
            + clean_markdown((SRC / md_path).read_text())
        )
    (BUILD / "llms-full.txt").write_text("\n\n---\n\n".join(parts))

    # llms.txt: the curated file from src, with the site address filled in.
    llms = (SRC / "llms.txt").read_text().replace("{{SITE_URL}}", SITE_URL)
    for link in re.findall(re.escape(SITE_URL) + r"/([^)\s]+)", llms):
        if not (BUILD / link).is_file():
            fail(f"llms.txt links to {link}, which is not in the build")
    (BUILD / "llms.txt").write_text(llms)

    print(
        f"postbuild: {len(pages)} pages, sitemap.xml, robots.txt, llms.txt, "
        f"llms-full.txt ({len(FULL_PAGES)} pages)"
    )
    if without_description:
        print(
            "postbuild: no paragraph to describe, kept the book description: "
            + ", ".join(without_description)
        )


if __name__ == "__main__":
    main()
