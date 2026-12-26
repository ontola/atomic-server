// @wc-ignore-file
import {
  HTML_NS,
  allElements,
  pagePath,
  relativePath,
  resolveFile,
} from './websiteSource';

export interface WebsiteProblem {
  /** With an error the website is broken; a warning is worth a look. */
  level: 'error' | 'warning';
  /** `index.html`, or empty for the website as a whole. */
  file: string;
  message: string;
}

export interface CleanContext {
  /** The file being cleaned. */
  file: string;
  /** Everything the website has, by path: pages, styles and pictures. */
  files: Record<string, unknown>;
  report(level: WebsiteProblem['level'], message: string): void;
}

/** Elements that run code, load a page or ask for input to send. */
const REMOVED = new Set([
  'script',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'portal',
  'form',
  'base',
  'noscript',
  'noembed',
  'noframes',
  'xmp',
  'plaintext',
]);

/** Attributes that load something, or send something somewhere. */
const LOADING = new Set([
  'src',
  'poster',
  'data',
  'background',
  'lowsrc',
  'dynsrc',
]);
const NEVER = new Set([
  'srcset',
  'imagesrcset',
  'srcdoc',
  'action',
  'formaction',
  'ping',
  'manifest',
  'codebase',
  'archive',
]);

const LINK_SCHEMES = /^(?:https?|mailto|tel|sms|geo|whatsapp):/i;
const INLINE_MEDIA =
  /^data:(?:image|audio|video|font|application\/(?:font|x-font)[\w-]*)[/;,]/i;

const compact = (value: string): string =>
  [...value].filter(char => char > ' ').join('');

const short = (value: string): string =>
  JSON.stringify(value.length > 80 ? `${value.slice(0, 80)}…` : value);

// A space after a hexadecimal escape belongs to it.
const CSS_ESCAPE = /\\(?:([0-9a-fA-F]{1,6})[ \t\n]?|([^\n]))/g;

const decodeCss = (text: string): string =>
  text.replace(CSS_ESCAPE, (_, hex?: string, char?: string) => {
    const code = hex ? parseInt(hex, 16) : 0;

    return hex
      ? code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : '\ufffd'
      : char!;
  });

const CSS_STRING = /"(?:\\[\s\S]|[^"\\\n])*"?|'(?:\\[\s\S]|[^'\\\n])*'?/;
const CSS_TOKENS = new RegExp(
  `/\\*[\\s\\S]*?(?:\\*/|$)|${CSS_STRING.source}|@?(?:[\\w-]|[^\\x00-\\x7f]|${CSS_ESCAPE.source})+\\(?`,
  'g',
);

/** Where the text from `start` ends: at `end`, outside strings and brackets. */
function endOf(css: string, start: number, end: string): number {
  const token = new RegExp(
    `/\\*[\\s\\S]*?(?:\\*/|$)|${CSS_STRING.source}|\\\\[\\s\\S]|[\\s\\S]`,
    'g',
  );
  token.lastIndex = start;
  let depth = 0;

  for (let match = token.exec(css); match; match = token.exec(css)) {
    if (depth === 0 && match[0] === end) return match.index;
    if (match[0] === '(') depth++;
    if (match[0] === ')') depth--;
  }

  return css.length;
}

/** Styles without anything that loads from elsewhere. */
export function cleanCss(source: string, ctx: CleanContext): string {
  // Every way to end a line is the same one to a browser.
  const css = source.replace(/\r\n?|\f/g, '\n');
  let result = '';
  let from = 0;
  const tokens = new RegExp(CSS_TOKENS);

  for (let match = tokens.exec(css); match; match = tokens.exec(css)) {
    const [token] = match;
    result += css.slice(from, match.index);
    from = tokens.lastIndex;

    if (token.startsWith('/*')) {
      // Something has to stay, or its neighbours become one word.
      result += '/**/';
      continue;
    }

    const name = /^["']/.test(token) ? '' : decodeCss(token).toLowerCase();

    if (name === '@import') {
      from = Math.min(endOf(css, from, ';') + 1, css.length);
      ctx.report(
        'warning',
        `Removed ${short(css.slice(match.index, from))}: put the styles in a file of the website and link it from every page.`,
      );
    } else if (/^(?:url|src)\($/.test(name)) {
      // An address without quotes ends at the first bracket.
      const quoted = /^\s*["']/.test(css.slice(from, from + 100));
      const end = quoted
        ? endOf(css, from, ')')
        : from + /^(?:\\[\s\S]|[^)\\])*/.exec(css.slice(from))![0].length;
      const raw = css.slice(from, end).trim();
      const address = decodeCss(
        quoted ? CSS_STRING.exec(raw)![0].replace(/^["']|["']$/g, '') : raw,
      ).trim();
      from = Math.min(end + 1, css.length);

      if (address.startsWith('#') || INLINE_MEDIA.test(compact(address))) {
        result += `${token}${raw})`;
      } else {
        result += 'url("data:,")';
        ctx.report(...unavailable(address, ctx));
      }
    } else if (/image-set\($/.test(name)) {
      const end = endOf(css, from, ')');
      const inner = css.slice(from, end);
      from = Math.min(end + 1, css.length);
      const strings = inner
        .replace(/type\([^)]*\)/gi, '')
        .match(new RegExp(CSS_STRING, 'g'));

      if (
        !/\\|\/\*/.test(inner) &&
        !/\b(?:url|src)\(\s*[^"'\s]/i.test(inner) &&
        strings?.every(text => INLINE_MEDIA.test(compact(text.slice(1))))
      ) {
        result += `${token}${inner})`;
      } else {
        result += 'none';
        ctx.report(
          'warning',
          'Removed an image-set() that loads a file. Show a picture with `<img data-file="…">`.',
        );
      }
    } else result += token;

    tokens.lastIndex = from;
  }

  return result + css.slice(from);
}

/** What to say about a file that cannot be loaded. */
function unavailable(
  address: string,
  ctx: CleanContext,
): [WebsiteProblem['level'], string] {
  return resolveFile(ctx.files, ctx.file, address) === undefined
    ? [
        'warning',
        `Removed ${short(address)}: a page loads nothing from another address.`,
      ]
    : [
        'error',
        `The file ${short(address)} does not exist. A picture from the drive is \`<img data-file="FILE">\`.`,
      ];
}

/** Whether an address of something to load may stay, as it should be written. */
function cleanSource(value: string, ctx: CleanContext): string | undefined {
  if (value.trim() === '' || value.trim().startsWith('#')) return value;
  if (INLINE_MEDIA.test(compact(value))) return value;

  const file = resolveFile(ctx.files, ctx.file, value);
  if (file && Object.hasOwn(ctx.files, file) && file.startsWith('assets/'))
    return relativePath(ctx.file, file);

  ctx.report(...unavailable(value, ctx));

  return undefined;
}

/** A link: to a page as a relative address, elsewhere as it is. */
function cleanLink(value: string, ctx: CleanContext): string | undefined {
  const href = value.trim();
  if (href === '' || href.startsWith('#')) return value;

  const file = resolveFile(ctx.files, ctx.file, href);

  if (file === undefined) {
    if (LINK_SCHEMES.test(href) || /^[\\/]{2}/.test(href)) return value;
    ctx.report(
      'error',
      /^(?:did|atomic):/i.test(href)
        ? `The link to ${short(href)} goes to something in the drive, which visitors cannot open.`
        : `Removed the link ${short(href)}: this kind of address is not allowed.`,
    );

    return undefined;
  }

  if (!Object.hasOwn(ctx.files, file)) {
    const pages = Object.keys(ctx.files)
      .filter(name => name.endsWith('index.html'))
      .map(pagePath);
    ctx.report(
      'error',
      `The link ${short(href)} goes to a page that does not exist. The pages are: ${pages.join(', ')}.`,
    );

    return value;
  }

  const [rest] = /[?#].*$/s.exec(href) ?? [''];
  // Stays on the page, also where the page has another address.
  if (file === ctx.file && rest.startsWith('#')) return rest;

  return relativePath(ctx.file, file) + rest;
}

function cleanAttribute(element: Element, attr: Attr, ctx: CleanContext) {
  const name = attr.name.toLowerCase();
  const local = name.replace(/^.*:/, '');
  const tag = element.localName;

  const drop = (why?: string) => {
    element.removeAttributeNode(attr);
    if (why) ctx.report('warning', `Removed \`${name}\` from <${tag}>: ${why}`);
  };

  const keep = (value: string | undefined) => {
    if (value === undefined) drop();
    else if (value !== attr.value) attr.value = value;
  };

  if (name.startsWith('on')) return drop('pages have no scripts.');
  if (/(?:^|;)(?:java|vb)script:/i.test(compact(attr.value)))
    return drop('pages have no scripts.');
  // The document would answer to that name instead of to its own properties.
  if (tag === 'img' && local === 'name') return drop('a picture needs none.');
  if (NEVER.has(local)) return drop('a page loads and sends nothing.');
  if (LOADING.has(local)) return keep(cleanSource(attr.value, ctx));

  if (local === 'href') {
    if (tag === 'link') return;

    return keep(
      tag === 'a' || tag === 'area'
        ? cleanLink(attr.value, ctx)
        : cleanSource(attr.value, ctx),
    );
  }

  if (
    name === 'style' ||
    (element.namespaceURI !== HTML_NS && attr.value.includes('('))
  )
    keep(cleanCss(attr.value, ctx));
}

function cleanLinkElement(element: Element, ctx: CleanContext) {
  const rel = (element.getAttribute('rel') ?? '').toLowerCase().trim();
  const href = element.getAttribute('href') ?? '';
  const file = resolveFile(ctx.files, ctx.file, href);

  if (rel === 'stylesheet' && file) {
    if (Object.hasOwn(ctx.files, file) && file.endsWith('.css'))
      element.setAttribute('href', relativePath(ctx.file, file));
    else ctx.report('error', `The style file ${short(href)} does not exist.`);

    return;
  }

  if (rel === 'canonical' && LINK_SCHEMES.test(href)) return;
  if (/\bicon$/.test(rel) && INLINE_MEDIA.test(compact(href))) return;

  element.remove();
  ctx.report(
    'warning',
    `Removed <link rel=${short(rel)} href=${short(href)}>: a page loads only its own style files.`,
  );
}

/**
 * The elements that go out together with what they are in, or give way to a
 * value or a document. What is wrong in them never reaches a visitor.
 */
export function replacedElements(doc: Document): ReadonlySet<Element> {
  const found = new Set<Element>();

  // Nothing is filled in within a link that is filled in: it keeps its content.
  const look = (root: ParentNode, inLink: boolean) => {
    for (const element of root.children) {
      const tag = element.localName.toLowerCase();
      const content =
        tag === 'template'
          ? ((element as HTMLTemplateElement).content ?? element)
          : element;
      const isField = element.hasAttribute('data-field');
      const isReplaced =
        tag === 'template'
          ? !element.hasAttribute('data-each')
          : (isField && tag !== 'a') ||
            (!isField && element.hasAttribute('data-document'));

      if (REMOVED.has(tag) || (isReplaced && !inLink))
        allElements(content).forEach(inside => found.add(inside));
      else look(content, inLink || (isField && tag === 'a'));
    }
  };

  look(doc, false);

  return found;
}

/**
 * Takes out of a page what a website may not have, says what that was, and
 * makes addresses within the website relative.
 */
export function cleanPage(doc: Document, context: CleanContext): void {
  const replaced = replacedElements(doc);
  const silent: CleanContext = { ...context, report: () => undefined };

  const comments = (root: Node) => {
    for (const child of [...root.childNodes]) {
      if (
        child.nodeType === Node.COMMENT_NODE ||
        child.nodeType === Node.PROCESSING_INSTRUCTION_NODE
      )
        child.remove();
      else comments(child);
    }
  };

  comments(doc);

  for (const element of allElements(doc)) {
    const tag = element.localName.toLowerCase();
    // Cleaned all the same: it stays when there is nothing to replace it with.
    const ctx = replaced.has(element) ? silent : context;

    if (tag === 'template')
      comments((element as HTMLTemplateElement).content ?? element);

    const animated = compact(element.getAttribute('attributeName') ?? '');

    if (
      REMOVED.has(tag) ||
      (tag === 'meta' && element.hasAttribute('http-equiv')) ||
      /^(?:on|(?:xlink:)?href$)/i.test(animated)
    ) {
      element.remove();
      ctx.report(
        'warning',
        `Removed <${tag}>: a page has no scripts, frames or forms.${tag === 'form' ? ' For contact, link to mailto: or tel:.' : ''}`,
      );
      continue;
    }

    for (const attr of [...element.attributes])
      cleanAttribute(element, attr, ctx);

    if (tag === 'link') cleanLinkElement(element, ctx);
    if (tag === 'style')
      element.textContent = cleanCss(element.textContent ?? '', ctx);
  }
}
