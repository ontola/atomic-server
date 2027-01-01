// @wc-ignore-file
import { EDIT } from './buildWebsite';
import type { WebsiteArtifact } from './websiteExport';
import {
  HTML_NS,
  pagePath,
  parseHtml,
  resolveFile,
  serializeHtml,
} from './websiteSource';

/**
 * Where a link to another page points. WebKit runs no click handler in a frame
 * without scripts, so the frame loads this empty page and its `load` event
 * says which page was meant (`linkedPage`).
 */
const PAGE_URL = 'about:blank#';
/** Where a link goes that stays where it is. */
const NOWHERE = 'about:srcdoc#-';
const POLICY =
  "default-src 'none'; style-src 'unsafe-inline'; img-src blob: data:; font-src data:; media-src data:; form-action 'none'";

/** On the element whose content an editor in the app covers. */
export const COVERED = 'data-edit-covered';

/** What a page needs while the app edits it: the app has the scrollbar. */
const EDIT_STYLE = `html { scrollbar-width: none !important; }
html::-webkit-scrollbar { display: none !important; }
[${EDIT.property}]:empty::before { content: "+"; padding-inline: 0.4em; opacity: 0.5; }
[${COVERED}] > * { display: none !important; }
@media (hover: none) {
  [${EDIT.text}], [${EDIT.resource}], [${EDIT.document}] { outline: 1px dashed color-mix(in srgb, currentColor 45%, transparent); outline-offset: 3px; }
}`;

/** The page a frame went to by a link, if that is what it did. */
export const linkedPage = (doc: Document): string | undefined =>
  doc.URL.startsWith(PAGE_URL) ? doc.URL.slice(PAGE_URL.length) : undefined;

/**
 * One page of a built website as a document of its own, for a frame with
 * `sandbox="allow-same-origin"`: a frame shows it from text, so the styles go
 * into it and pictures come from `assetUrls`, by their path.
 */
export function previewHtml(
  { files }: Pick<WebsiteArtifact, 'files'>,
  file: string,
  assetUrls: Record<string, string>,
  edit = false,
): string {
  const doc = parseHtml(files[file] ?? '');
  // Versions of the first renderer have a base: their addresses start there.
  const base = doc.querySelector('base');
  const from = base ? 'index.html' : file;
  base?.remove();
  const known = { ...files, ...assetUrls };

  doc
    .querySelectorAll('script, meta[http-equiv]')
    .forEach(element => element.remove());

  for (const view of doc.querySelectorAll('iframe')) {
    const note = doc.createElement('p');
    note.textContent = 'Search works on the published site.';
    note.style.opacity = '0.7';
    view.replaceWith(note);
  }

  for (const link of doc.querySelectorAll('link')) {
    if (link.namespaceURI !== HTML_NS || link.rel !== 'stylesheet') {
      link.remove();
      continue;
    }

    const css = resolveFile(known, from, link.getAttribute('href') ?? '');
    const style = doc.createElement('style');
    // Within a page, the end tag would end the styles.
    style.textContent = (css && files[css])?.replace(/<\//g, '<\\/') ?? '';
    link.replaceWith(style);
  }

  for (const element of doc.querySelectorAll('[src]')) {
    const asset = resolveFile(known, from, element.getAttribute('src')!);
    if (asset && Object.hasOwn(assetUrls, asset))
      element.setAttribute('src', assetUrls[asset]);
  }

  for (const link of doc.querySelectorAll('a, area')) {
    link.removeAttribute('xlink:href');
    const href = link.getAttribute('href');
    if (href === null) continue;
    const page = resolveFile(known, from, href);

    if (href.startsWith('#')) {
      link.setAttribute('href', `about:srcdoc${href}`);
    } else if (page && page !== file && Object.hasOwn(files, page)) {
      link.setAttribute('href', `${PAGE_URL}${pagePath(page)}`);
    } else {
      // Any other address would load in the frame, in place of the page.
      link.setAttribute('href', NOWHERE);
    }

    link.removeAttribute('target');
  }

  if (edit) {
    const style = doc.createElement('style');
    style.textContent = EDIT_STYLE;
    doc.head.append(style);

    // What is folded away cannot be clicked.
    for (const details of doc.querySelectorAll('details')) {
      details.removeAttribute('name');
      details.setAttribute('open', '');
    }
  }

  const policy = doc.createElement('meta');
  policy.setAttribute('http-equiv', 'Content-Security-Policy');
  policy.setAttribute('content', POLICY);
  doc.head.prepend(policy);

  return serializeHtml(doc);
}
