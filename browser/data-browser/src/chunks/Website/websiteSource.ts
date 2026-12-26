// @wc-ignore-file

/** The source of a website: its HTML and CSS files by path. */
export type WebsiteFiles = Record<string, string>;

export const HTML_NS = 'http://www.w3.org/1999/xhtml';

/** The attributes of `websiteGuide.md` that name data of the person. */
export const REFERENCES = [
  'data-each',
  'data-resource',
  'data-document',
  'data-file',
] as const;

/** Every attribute of `websiteGuide.md`. */
export const REFERENCE_ATTRIBUTES = [
  ...REFERENCES,
  'data-field',
  'data-sort',
  'data-limit',
  'data-where',
];

export const parseHtml = (source: string): Document =>
  new DOMParser().parseFromString(source, 'text/html');

export const serializeHtml = (doc: Document): string =>
  `<!doctype html>\n${doc.documentElement.outerHTML}`;

const isTemplate = (element: Element): element is HTMLTemplateElement =>
  element.localName === 'template' && 'content' in element;

/** Every element in document order, those inside templates too. */
export function allElements(root: ParentNode): Element[] {
  return [...root.querySelectorAll('*')].flatMap(element =>
    isTemplate(element)
      ? [element, ...allElements(element.content)]
      : [element],
  );
}

/** `about/index.html` is the page `/about/`. */
export const pagePath = (file: string): string =>
  `/${file.replace(/index\.html$/, '')}`;

export const pageFile = (path: string): string => `${path.slice(1)}index.html`;

export interface WebsitePageInfo {
  file: string;
  /** `/` or `/about/`. */
  path: string;
  title: string;
}

/** The pages of a website, the home page first. */
export function websitePages(files: WebsiteFiles): WebsitePageInfo[] {
  return Object.keys(files)
    .filter(file => file.endsWith('index.html'))
    .map(file => ({
      file,
      path: pagePath(file),
      title: parseHtml(files[file]).title || pagePath(file),
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

/** The subjects a page or website names, without what is inside a table. */
export function referencedSubjects(files: WebsiteFiles): string[] {
  const subjects = Object.keys(files)
    .filter(file => file.endsWith('.html'))
    .flatMap(file => allElements(parseHtml(files[file])))
    .flatMap(element =>
      REFERENCES.flatMap(name => element.getAttribute(name)?.trim() || []),
    );

  return [...new Set(subjects)];
}

/**
 * Which file `href` in `from` points at, whether or not it exists. Undefined
 * for an address outside the website.
 */
export function resolveFile(
  files: Record<string, unknown>,
  from: string,
  href: string,
): string | undefined {
  if (/^\s*(?:[a-z][a-z0-9+.-]*:|[\\/]{2})/i.test(href)) return undefined;

  let path: string;

  try {
    path = decodeURI(new URL(href, `http://site/${from}`).pathname).slice(1);
  } catch {
    return undefined;
  }

  if (Object.hasOwn(files, path)) return path;
  if (path === '' || path.endsWith('/')) return `${path}index.html`;

  return Object.hasOwn(files, `${path}/index.html`)
    ? `${path}/index.html`
    : path;
}

/** The relative address of `to`, as seen from the file `from`. */
export function relativePath(from: string, to: string): string {
  const here = from.split('/').slice(0, -1);
  const there = to.split('/');
  let shared = 0;
  while (shared < there.length - 1 && here[shared] === there[shared]) shared++;

  return '../'.repeat(here.length - shared) + there.slice(shared).join('/');
}

// Only what HTML calls whitespace: a non-breaking space is text.
const TEXT = /[^\t\n\f\r ]/;
const NOT_EDITABLE =
  'script,style,textarea,select,noscript,[data-field],[data-document]';

/**
 * The texts of a page a person can change in place. Their position in this
 * list is the N of `FILE:N`. What a template repeats is not among them.
 */
export function editableTexts(doc: Document): Text[] {
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  const texts: Text[] = [];

  while (walker.nextNode()) {
    const text = walker.currentNode as Text;
    const parent = text.parentElement!;

    if (
      TEXT.test(text.data) &&
      parent.namespaceURI === HTML_NS &&
      !parent.closest(NOT_EDITABLE)
    )
      texts.push(text);
  }

  return texts;
}

const escapeText = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// A comment, an element whose content is no markup, a tag, or a run of text.
const TOKENS =
  /<!--[\s\S]*?(?:-->|$)|<(script|style|textarea|title)\b[\s\S]*?(?:<\/\1\s*>|$)|<[a-z/!?](?:"[^"]*"|'[^']*'|[^'">])*>|(?:[^<]+|<(?![a-z/!?]))+/gi;

/** What was shown of a text or a field is not what is stored now. */
export class WebsiteChangedError extends Error {
  constructor() {
    super('This was changed by someone else in the meantime.');
  }
}

/** A text of a page as a person saw it. */
export interface WebsiteTextPlace {
  file: string;
  /** Its position in `editableTexts`. */
  number: number;
  /** What was in the file then. */
  source: string;
}

/**
 * Where a text is now, when others were added, removed or changed around it.
 * Undefined when it was changed itself.
 */
function textNow(
  before: string[],
  now: string[],
  number: number,
): number | undefined {
  const words = (text: string) => text.replace(/[\t\n\f\r ]+/g, ' ').trim();
  const same = (a: string | undefined, b: string | undefined) =>
    a !== undefined && b !== undefined && words(a) === words(b);
  let start = 0;
  while (same(before[start], now[start])) start++;
  if (number < start) return number;

  let end = 0;
  while (same(before.at(-1 - end), now.at(-1 - end))) end++;

  return before.length - number <= end
    ? number + now.length - before.length
    : undefined;
}

/**
 * The source files with one text changed. The rest of the source stays as it
 * was written. Throws a `WebsiteChangedError` when the text is not what the
 * person saw anymore.
 */
export function replaceSourceText(
  files: WebsiteFiles,
  place: WebsiteTextPlace,
  newText: string,
): WebsiteFiles {
  const { file } = place;
  const source = files[file];
  const doc = source === undefined ? undefined : parseHtml(source);
  const nodes = doc && editableTexts(doc);
  const index =
    source === place.source
      ? place.number
      : textNow(
          editableTexts(parseHtml(place.source)).map(node => node.data),
          (nodes ?? []).map(node => node.data),
          place.number,
        );
  if (!doc || index === undefined || !nodes?.[index])
    throw new WebsiteChangedError();

  const texts = nodes.map(node => node.data);
  const text = newText.trim();
  const [, before, old, after] =
    /^([\t\n\f\r ]*)([\s\S]*?)([\t\n\f\r ]*)$/.exec(texts[index])!;
  if (text === old) return files;

  const wanted = JSON.stringify(
    texts.flatMap((value, i) =>
      i !== index ? value : text ? before + text + after : [],
    ),
  );

  for (const token of source.matchAll(TOKENS)) {
    const [run] = token;
    if (run[0] === '<' && /^<[a-z/!?]/i.test(run)) continue;
    if (!run.includes('&') && run.replace(/\r\n?/g, '\n') !== texts[index])
      continue;

    const changed =
      source.slice(0, token.index) +
      run.replace(
        /^([\t\n\f\r ]*)[\s\S]*?([\t\n\f\r ]*)$/,
        (_, start: string, end: string) => start + escapeText(text) + end,
      ) +
      source.slice(token.index + run.length);
    // The parser has the last word on which text this was.
    const result = editableTexts(parseHtml(changed)).map(node => node.data);
    if (JSON.stringify(result) === wanted) return { ...files, [file]: changed };
  }

  // Markup the parser had to repair: the text has no place of its own in it.
  nodes[index].data = text ? before + text + after : '';

  return { ...files, [file]: serializeHtml(doc) };
}
