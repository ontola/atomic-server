// @wc-ignore-file
import {
  blobSubjectFromDownloadUrl,
  Datatype,
  type JSONValue,
  type Resource,
  type Store,
} from '@tomic/react';
import {
  cleanCss,
  cleanPage,
  replacedElements,
  type CleanContext,
  type WebsiteProblem,
} from './cleanWebsite';
import { renderDocument, type RichNode } from './renderWebsite';
import { storeWebsiteAsset, type WebsiteAsset } from './websiteAssets';
import {
  filterRows,
  sortRows,
  subjectsIn,
  websiteReader,
  type WebsiteColumn,
  type WebsiteColumns,
  type ShownItem,
  type WebsiteSources,
} from './websiteContent';
import { snapshotDocumentImage, snapshotWebsiteImage } from './websiteMedia';
import {
  REFERENCE_ATTRIBUTES,
  allElements,
  editableTexts,
  parseHtml,
  relativePath,
  serializeHtml,
  type WebsiteFiles,
} from './websiteSource';

/** What the hosting server takes at most (`lib/src/website.rs`). */
const MAX_PACKAGE_BYTES = 5_000_000;
const MAX_PACKAGE_FILES = 100;

/** The rows one `data-each` shows at most. */
export const MAX_ROWS = 500;

/**
 * What edit mode leaves on the elements, for changing them in place. Never in
 * what is published.
 */
export const EDIT = {
  /**
   * The texts directly in this element, as `CHILD:N` with a space between:
   * which of its child nodes, and its position in `editableTexts`. On the
   * element around it, because one more element would change what the styles of
   * the page apply to.
   */
  text: 'data-edit-text',
  /** The subject of the row a field is from, or of a picture. */
  resource: 'data-edit-resource',
  /** The property of that field, when it can be changed as text. */
  property: 'data-edit-property',
  /** The subject of a document. */
  document: 'data-edit-document',
} as const;

const EDIT_PREFIX = 'data-edit-';

const AS_TEXT: ReadonlySet<Datatype> = new Set([
  Datatype.STRING,
  Datatype.INTEGER,
  Datatype.FLOAT,
]);

export interface WebsiteBuild {
  files: WebsiteFiles;
  /** The pictures, by the path they have on the website. */
  assets: Record<string, WebsiteAsset>;
  digest: string;
  problems: WebsiteProblem[];
  sources: WebsiteSources;
  /** What it shows of the drive, each thing once per kind. */
  shown: ShownItem[];
}

/** Where `data-field` finds its columns and its values. */
interface Scope {
  resource: Resource;
  columns: WebsiteColumns;
}

export async function artifactDigest(
  files: Record<string, string>,
  assets: Record<string, WebsiteAsset> = {},
): Promise<string> {
  const sorted = (record: object) =>
    Object.entries(record).sort(([a], [b]) => a.localeCompare(b));
  const canonical = JSON.stringify(
    Object.keys(assets).length
      ? { files: sorted(files), assets: sorted(assets) }
      : sorted(files),
  );
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(canonical),
  );

  return Array.from(new Uint8Array(digest), b =>
    b.toString(16).padStart(2, '0'),
  ).join('');
}

export const shownKey = ({ kind, subject }: Omit<ShownItem, 'title'>): string =>
  `${kind} ${subject}`;

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Turns the source of a website into the files that are published: puts the
 * data in, takes out what a page may not have. What is wrong is in `problems`;
 * the rest of the website is built all the same.
 */
export async function buildWebsite(
  store: Store,
  source: WebsiteFiles,
  { edit = false }: { edit?: boolean } = {},
): Promise<WebsiteBuild> {
  const reader = websiteReader(store);
  const files: WebsiteFiles = {};
  const assets: Record<string, WebsiteAsset> = {};
  const problems: WebsiteProblem[] = [];
  const shown = new Map<string, ShownItem>();
  const images = new Map<string, Promise<string>>();
  let imageQueue: Promise<unknown> = Promise.resolve();

  const report = (
    level: WebsiteProblem['level'],
    file: string,
    message: string,
  ) => {
    // Every row of a table would say the same.
    if (!problems.some(p => p.file === file && p.message === message))
      problems.push({ level, file, message });
  };

  const show = (
    kind: ShownItem['kind'],
    { subject, title }: Pick<Resource, 'subject' | 'title'>,
    document?: string,
  ) => {
    const key = shownKey({ kind, subject });
    if (!shown.has(key))
      shown.set(key, {
        kind,
        subject,
        title,
        ...(document ? { document } : {}),
      });
  };

  const addImage = async (blob: Blob): Promise<string> => {
    const asset = await storeWebsiteAsset(store, blob);
    const path = `assets/${asset.hash}.${asset.mimeType.slice('image/'.length)}`;
    assets[path] = asset;

    return path;
  };

  /** One at a time: decoding many large pictures at once takes the memory. */
  const image = (key: string, load: () => Promise<Blob>): Promise<string> => {
    let pending = images.get(key);

    if (!pending) {
      pending = imageQueue.then(load).then(addImage);
      images.set(key, pending);
      imageQueue = pending.catch(() => undefined);
    }

    return pending;
  };

  const driveImage = (subject: string) =>
    image(subject, async () => {
      const picture = await reader.read(subject);
      const blob = await snapshotWebsiteImage(store, subject);
      show('file', picture);

      return blob;
    });

  const packageDocument = async (
    node: RichNode,
    document: string,
  ): Promise<RichNode> => {
    if (node.type === 'image') {
      const src = String(node.attrs?.src ?? '');
      const path = await image(src, () => snapshotDocumentImage(store, src));
      // Without one, the picture is in the text itself.
      const subject = blobSubjectFromDownloadUrl(src);
      if (subject)
        show(
          'file',
          { subject, title: String(node.attrs?.alt ?? '') },
          document,
        );

      return { ...node, attrs: { ...node.attrs, src: `/${path}` } };
    }

    const content: RichNode[] = [];
    for (const child of node.content ?? [])
      content.push(await packageDocument(child, document));

    return { ...node, content };
  };

  const buildPage = async (file: string) => {
    const doc = parseHtml(source[file]);
    const lang = pageLanguage(doc);
    const problem = (level: WebsiteProblem['level'], message: string) =>
      report(level, file, message);
    const context: CleanContext = {
      file,
      files: source,
      report: problem,
    };

    // What can be edited is for the build to say, never for the page.
    for (const element of allElements(doc))
      for (const { name } of [...element.attributes])
        if (name.toLowerCase().startsWith(EDIT_PREFIX))
          element.removeAttribute(name);

    const ownTexts = edit ? editableTexts(doc) : [];

    cleanPage(doc, context);

    if (!doc.title.trim())
      problem('warning', 'The page has no <title>. Search engines show it.');
    const replaced = replacedElements(doc);

    for (const img of allElements(doc)) {
      if (img.localName !== 'img' || img.hasAttribute('alt')) continue;
      const which = ['data-field', 'data-file']
        .filter(name => img.hasAttribute(name))
        .map(name => ` ${name}="${img.getAttribute(name)}"`);
      if (!replaced.has(img))
        problem(
          'warning',
          `The picture <img${which.join('')}> has no \`alt\`: add alt="…" that says what it shows, or alt="" for decoration.`,
        );
      // Never the name of the row or the file: the page did not ask for it.
      if (which.length) img.setAttribute('alt', '');
    }

    const findColumn = (
      columns: WebsiteColumns,
      reference: string,
      attribute: string,
    ): WebsiteColumn | undefined => {
      const column = columns.find(reference);
      if (!column)
        problem(
          'error',
          `${attribute}="${reference}": there is no such column. The columns are: ${columns.names.join(', ') || 'none'}.`,
        );

      return column;
    };

    const showImage = async (img: Element, subject: string, where: string) => {
      try {
        img.setAttribute('src', relativePath(file, await driveImage(subject)));
      } catch (error) {
        problem('error', `${where}: ${messageOf(error)}`);
        img.removeAttribute('src');
      }
    };

    const fillField = async (element: Element, scope: Scope | undefined) => {
      const reference = element.getAttribute('data-field')!;
      if (!scope)
        return problem(
          'error',
          `data-field="${reference}" is not inside a data-each or a data-resource.`,
        );
      const column = findColumn(scope.columns, reference, 'data-field');
      if (!column) return;

      const { resource } = scope;
      const value = resource.get(column.subject) as JSONValue;
      const where = `data-field="${reference}"`;

      if (edit) {
        element.setAttribute(EDIT.resource, resource.subject);
        if (
          AS_TEXT.has(column.datatype) &&
          !column.isFile &&
          !['img', 'a'].includes(element.localName)
        )
          element.setAttribute(EDIT.property, column.subject);
      }

      if (element.localName === 'img') {
        const [subject] = subjectsIn(value);
        if (!column.isFile && value !== undefined)
          problem(
            'error',
            `${where} on an <img> needs a file column, and "${column.name}" is not one.`,
          );
        else if (subject) return showImage(element, subject, where);

        return element.remove();
      }

      if (element.localName === 'a') {
        const text = typeof value === 'string' ? value.trim() : '';
        const href = addressOf(text);

        // A link that goes nowhere is no use to a visitor.
        if (!href) {
          if (text)
            problem(
              'warning',
              `${where}: ${JSON.stringify(text)} is not an address to link to.`,
            );

          return element.remove();
        }

        element.setAttribute('href', href);
        if (!element.textContent?.trim() && !element.firstElementChild)
          element.textContent = text;

        return;
      }

      element.textContent = '';

      if (column.isFile) {
        for (const subject of subjectsIn(value)) {
          const img = doc.createElement('img');
          img.setAttribute('alt', '');
          await showImage(img, subject, where);
          element.append(img);
          problem(
            'warning',
            `The pictures of ${where} on a <${element.localName}> have no \`alt\`: use <img ${where} alt="…"> that says what they show, or alt="" for decoration.`,
          );
        }

        return;
      }

      let texts: (string | undefined)[] = [];

      try {
        texts = await reader.texts(value, column, lang, linked =>
          show('name', linked),
        );
      } catch (error) {
        problem(
          'error',
          `${where} of "${resource.title}": ${messageOf(error)}`,
        );
      }

      if (texts.includes(undefined))
        problem(
          'warning',
          `${where}: something it refers to has no name or could not be read, and is left out.`,
        );
      texts
        .filter(text => text !== undefined)
        .join(', ')
        .split('\n')
        .forEach((line, index) => {
          if (index > 0) element.append(doc.createElement('br'));
          element.append(line);
        });
    };

    const fillEach = async (template: HTMLTemplateElement) => {
      const subject = template.getAttribute('data-each')!;
      const { content } = template;

      try {
        const { table, columns, rows: all } = await reader.readTable(subject);
        show('table', table);

        // Also when there are no rows to find it out with.
        for (const element of content.querySelectorAll('[data-field]'))
          if (!element.closest('[data-resource]'))
            findColumn(
              columns,
              element.getAttribute('data-field')!,
              'data-field',
            );

        let rows = all;
        const where = template.getAttribute('data-where');

        if (where !== null) {
          const [, name, wanted] = /^([^=]*)=([\s\S]*)$/.exec(where) ?? [];
          if (name === undefined)
            throw new Error(
              `data-where="${where}" has to be written as "Column=Value".`,
            );
          const column = findColumn(columns, name, 'data-where');
          if (
            column?.options &&
            !column.options.some(
              ({ name: option, subject: tag }) =>
                option.toLowerCase() === wanted.trim().toLowerCase() ||
                tag === wanted.trim(),
            )
          )
            problem(
              'error',
              `data-where="${where}": "${column.name}" has no such option. The options are: ${column.options.map(option => option.name).join(', ')}.`,
            );
          // Without knowing which rows are meant, none is shown.
          rows = column
            ? await filterRows(rows, column, wanted, reader, lang)
            : [];
        }

        const sort = template.getAttribute('data-sort')?.trim();

        if (sort) {
          const descending = sort.startsWith('-');
          const column = findColumn(
            columns,
            descending ? sort.slice(1) : sort,
            'data-sort',
          );
          if (column)
            rows = await sortRows(rows, column, descending, reader, lang);
        }

        const limit = template.getAttribute('data-limit');

        if (limit !== null) {
          if (/^\s*\d+\s*$/.test(limit)) rows = rows.slice(0, Number(limit));
          else
            problem('error', `data-limit="${limit}" has to be a whole number.`);
        }

        if (rows.length > MAX_ROWS) {
          problem(
            'warning',
            `data-each="${subject}" has ${rows.length} rows; only the first ${MAX_ROWS} are shown. Use data-limit or data-where.`,
          );
          rows = rows.slice(0, MAX_ROWS);
        }

        for (const resource of rows) {
          const part = doc.importNode(content, true);
          await fill(part, { resource, columns });
          template.before(part);
        }
      } catch (error) {
        problem('error', `data-each="${subject}": ${messageOf(error)}`);
      }

      template.remove();
    };

    const fillDocument = async (element: Element) => {
      const subject = element.getAttribute('data-document')!;
      element.textContent = '';

      try {
        const resource = await reader.read(subject);
        const { readDocumentV2TiptapJson } =
          await import('../RTE/readDocumentV2TiptapJson');
        const result = readDocumentV2TiptapJson(resource, store);
        if (!result.ok) throw new Error(result.error);
        element.innerHTML = renderDocument(
          await packageDocument(result.docJson as RichNode, resource.subject),
        );
        show('document', resource);
        for (const img of element.querySelectorAll('img'))
          img.setAttribute(
            'src',
            relativePath(file, img.getAttribute('src')!.slice(1)),
          );
        if (edit) element.setAttribute(EDIT.document, resource.subject);
      } catch (error) {
        problem('error', `data-document="${subject}": ${messageOf(error)}`);
      }
    };

    /** Fills what is in `root`, with `scope` for the fields in it. */
    const fill = async (root: ParentNode, scope?: Scope): Promise<void> => {
      for (const element of [...root.children]) {
        if (element.localName === 'template') {
          if (element.hasAttribute('data-each'))
            await fillEach(element as HTMLTemplateElement);
          else {
            problem('warning', 'Removed a <template> without data-each.');
            element.remove();
          }

          continue;
        }

        if (element.hasAttribute('data-each'))
          problem(
            'error',
            `data-each="${element.getAttribute('data-each')}" is on a <${element.localName}>. Put it on a <template> around what has to repeat.`,
          );

        let inner = scope;
        const subject = element.getAttribute('data-resource');

        if (subject !== null) {
          inner = undefined;

          try {
            const resource = await reader.read(subject);
            const columns = await reader.resourceColumns(resource);
            inner = { resource, columns };
            show('resource', resource);
          } catch (error) {
            problem('error', `data-resource="${subject}": ${messageOf(error)}`);
            // Its fields would each say that they are not in a resource.
            element
              .querySelectorAll('[data-field]')
              .forEach(field => field.removeAttribute('data-field'));
            element.removeAttribute('data-field');
          }
        }

        const picture = element.getAttribute('data-file');

        if (picture !== null) {
          if (element.localName === 'img') {
            await showImage(element, picture, `data-file="${picture}"`);
            if (edit) element.setAttribute(EDIT.resource, picture);
          } else
            problem(
              'error',
              `data-file="${picture}" is on a <${element.localName}>, and works on an <img> only.`,
            );
        }

        if (element.hasAttribute('data-field')) await fillField(element, inner);
        else if (element.hasAttribute('data-document'))
          await fillDocument(element);
        else await fill(element, inner);
      }
    };

    await fill(doc);

    for (const element of allElements(doc)) {
      for (const { name, value } of [...element.attributes])
        if (
          REFERENCE_ATTRIBUTES.includes(name) ||
          (!edit && /(?:^|\s)(?:did:ad|atomic):/.test(value))
        )
          element.removeAttribute(name);
    }

    completeHead(doc);
    markTexts(ownTexts);

    // What a browser makes of the result has to be clean as well.
    let html = serializeHtml(doc);

    for (let turn = 0; ; turn++) {
      const again = parseHtml(html);
      cleanPage(again, {
        file,
        files: { ...source, ...assets },
        report: () => undefined,
      });
      const next = serializeHtml(again);
      if (next === html) break;

      if (turn === 5) {
        problem('error', 'The HTML of this page cannot be read reliably.');
        html = serializeHtml(parseHtml(''));
        break;
      }

      html = next;
    }

    files[file] = html;
  };

  for (const file of Object.keys(source).sort()) {
    if (file.endsWith('.html')) await buildPage(file);
    else
      files[file] = cleanCss(source[file], {
        file,
        files: source,
        report: (level, message) => report(level, file, message),
      });
  }

  if (!Object.hasOwn(source, 'index.html'))
    report(
      'error',
      'index.html',
      'There is no index.html, which is the home page of the website.',
    );

  const count = Object.keys(files).length + Object.keys(assets).length;
  const size = new TextEncoder().encode(
    JSON.stringify([files, source, [...shown.keys()]]),
  ).byteLength;
  if (count > MAX_PACKAGE_FILES || size > MAX_PACKAGE_BYTES)
    report(
      'error',
      '',
      `The website is too big to publish: ${count} files and pictures (at most ${MAX_PACKAGE_FILES}), ${Math.ceil(size / 1e6)} MB of text (at most ${MAX_PACKAGE_BYTES / 1e6}).`,
    );

  return {
    files,
    assets,
    digest: await artifactDigest(files, assets),
    problems,
    sources: reader.sources,
    shown: [...shown.values()],
  };
}

/** The language of the page, for dates and numbers. */
function pageLanguage(doc: Document): string {
  try {
    return Intl.getCanonicalLocales(doc.documentElement.lang)[0] ?? 'en';
  } catch {
    return 'en';
  }
}

/** Says on the element around each text which text it is. */
function markTexts(texts: Text[]) {
  texts.forEach((text, number) => {
    const parent = text.parentElement;
    if (!parent) return;
    // What stands next to each other is one text once it is read again.
    const runs: ChildNode[][] = [];

    for (const child of parent.childNodes) {
      const last = runs.at(-1);
      if (child instanceof Text && last?.[0] instanceof Text) last.push(child);
      else runs.push([child]);
    }

    const index = runs.findIndex(run => run.includes(text));
    if (runs[index].filter(({ textContent }) => textContent?.trim()).length > 1)
      return;
    const known = parent.getAttribute(EDIT.text);
    parent.setAttribute(
      EDIT.text,
      `${known ? `${known} ` : ''}${index}:${number}`,
    );
  });
}

function completeHead(doc: Document) {
  const add = (attributes: Record<string, string>) => {
    const meta = doc.createElement('meta');
    for (const [name, value] of Object.entries(attributes))
      meta.setAttribute(name, value);
    doc.head.prepend(meta);
  };

  if (!doc.querySelector('meta[name="viewport"]'))
    add({ name: 'viewport', content: 'width=device-width, initial-scale=1' });
  doc.querySelectorAll('meta[charset]').forEach(meta => meta.remove());
  add({ charset: 'utf-8' });
}

/** The link for a value a person typed: an address, an e-mail or a number. */
function addressOf(value: string): string | undefined {
  if (/^(?:https?:\/\/|mailto:|tel:)\S+$/i.test(value)) return value;
  if (/^[^\s@/:]+@[^\s@/:]+\.[^\s@/:]+$/.test(value)) return `mailto:${value}`;
  if (/^\+?\d[\d\s().-]{5,}$/.test(value))
    return `tel:${value.replace(/[^\d+]/g, '')}`;
  if (/^[\w-]+(?:\.[\w-]+)+(?:[/?#]\S*)?$/.test(value))
    return `https://${value}`;

  return undefined;
}
