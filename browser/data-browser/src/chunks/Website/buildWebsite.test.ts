// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest';
import {
  core,
  dataBrowser,
  Datatype,
  Resource,
  server,
  Store,
  StoreEvents,
  urls,
  type JSONValue,
} from '@tomic/react';
import { buildWebsite, EDIT, MAX_ROWS } from './buildWebsite';
import { editTargets } from './editTargets';
import type { WebsiteProblem } from './cleanWebsite';
import websiteCases from './websiteCases.json';
import { watchSources } from './websiteContent';
import { parseHtml, replaceSourceText } from './websiteSource';

const documentJson = vi.hoisted(() => ({ value: {} as unknown }));

vi.mock('./optimizeWebsiteImage', () => ({
  optimizeWebsiteImage: async (blob: Blob) => blob,
}));
vi.mock('../RTE/readDocumentV2TiptapJson', () => ({
  readDocumentV2TiptapJson: () => ({ ok: true, docJson: documentJson.value }),
}));
// The rows come from the store below, in the order they were added.
vi.mock('@tomic/react', async importOriginal => {
  const original = await importOriginal<typeof import('@tomic/react')>();

  return {
    ...original,
    CollectionBuilder: class {
      private parent = '';
      constructor(private from: Store) {}
      setProperty = () => this;
      setValue = (parent: string) => {
        this.parent = parent;

        return this;
      };
      addFilter = () => this;
      setSortBy = () => this;
      setPageSize = () => this;
      setDrive = () => this;
      build = () => ({
        getAllMembers: async () =>
          [...this.from.resources.values()]
            .filter(
              row =>
                row.get(original.core.properties.parent) === this.parent &&
                row.hasClasses(CLASS),
            )
            .map(row => row.subject),
      });
    },
  };
});

const id = (name: string) => `did:ad:${name.padEnd(88, '0')}`;
const CLASS = id('class');
const TABLE = id('table');
const NAME = core.properties.name;
const PRICE = id('price');
const STATUS = id('status');
const DATE = id('date');
const PHOTO = id('photo');
const LINK = id('link');
const FRESH = id('fresh');
const OLD = id('old');
const PICTURE = id('picture');
const DOCUMENT = id('document');
const HASH = 'ab'.repeat(32);

let store: Store;

function add(subject: string, values: Record<string, JSONValue>) {
  const resource = new Resource(subject);
  resource.applyHydratedValues(Object.entries(values));
  resource.loading = false;
  resource.new = false;
  store.addResource(resource, { skipCommitCompare: true });

  return store.resources.get(store.normalizeSubject(subject))!;
}

const property = (
  subject: string,
  name: string,
  datatype: Datatype,
  more: Record<string, JSONValue> = {},
) =>
  add(subject, {
    [core.properties.isA]: [core.classes.property],
    [NAME]: name,
    [core.properties.shortname]: name.toLowerCase().replaceAll(' ', '-'),
    [core.properties.description]: name,
    [core.properties.datatype]: datatype,
    ...more,
  });

const row = (name: string, values: Record<string, JSONValue> = {}) =>
  add(id(name), {
    [core.properties.isA]: [CLASS],
    [core.properties.parent]: TABLE,
    [NAME]: name,
    ...values,
  });

const cases: {
  name: string;
  files: Record<string, string>;
  problems: { level: string; file: string; says: string }[];
}[] = websiteCases as never;

const page = (body: string, head = '<title>Shop</title>', lang = 'en') =>
  `<!doctype html><html lang="${lang}"><head>${head}</head><body>${body}</body></html>`;

const build = async (
  body: string,
  options?: { edit: boolean },
  lang = 'en',
) => {
  const built = await buildWebsite(
    store,
    { 'index.html': page(body, undefined, lang) },
    options,
  );

  return {
    ...built,
    body: parseHtml(built.files['index.html']).body,
    errors: built.problems
      .filter(({ level }) => level === 'error')
      .map(({ message }) => message),
    warnings: built.problems
      .filter(({ level }) => level === 'warning')
      .map(({ message }) => message),
  };
};

beforeEach(() => {
  store = new Store({ connect: false });
  vi.spyOn(store, 'getClientDb').mockReturnValue({
    getBlob: async () => new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    blake3Hash: async () => new Uint8Array(32).fill(0xab),
    putBlob: async () => undefined,
  } as never);
  property(NAME, 'Name', Datatype.STRING);
  property(PRICE, 'Price', Datatype.FLOAT, {
    [urls.properties.constraints.numberFormatting]:
      urls.instances.numberFormats.currency,
    [dataBrowser.properties.currency]: 'EUR',
  });
  property(STATUS, 'Status', Datatype.RESOURCEARRAY, {
    [core.properties.allowsOnly]: [FRESH, OLD],
  });
  property(DATE, 'Baked on', Datatype.DATE);
  property(PHOTO, 'Photo', Datatype.ATOMIC_URL, {
    [core.properties.classtype]: server.classes.file,
  });
  property(LINK, 'Link', Datatype.STRING);
  add(FRESH, { [NAME]: 'Fresh today', [core.properties.shortname]: 'fresh' });
  add(OLD, { [NAME]: 'Yesterday', [core.properties.shortname]: 'old' });
  add(CLASS, {
    [core.properties.isA]: [core.classes.class],
    [core.properties.shortname]: 'bread',
    [core.properties.requires]: [NAME],
    [core.properties.recommends]: [PRICE, STATUS, DATE, PHOTO, LINK],
  });
  add(TABLE, {
    [core.properties.isA]: [dataBrowser.classes.table],
    [NAME]: 'Breads',
    [core.properties.classtype]: CLASS,
  });
  add(PICTURE, {
    [core.properties.isA]: [server.classes.file],
    [server.properties.filename]: 'rye.png',
    [server.properties.mimetype]: 'image/png',
    'https://atomicdata.dev/properties/blob': `did:ad:blob:${HASH}`,
  });
  add(DOCUMENT, {
    [core.properties.isA]: [dataBrowser.classes.documentV2],
    [NAME]: 'Our story',
  });
  row('Rye', {
    [PRICE]: 4.5,
    [STATUS]: [FRESH],
    [DATE]: '2026-12-24',
    [PHOTO]: PICTURE,
    [LINK]: 'info@bakery.example',
  });
  row('Brown <b>', { [PRICE]: 3, [STATUS]: [OLD] });
  row('Air');
});

it('repeats a template for every row and shows values as people read them', async () => {
  const { body, problems, files } = await build(
    `<ul><template data-each="${TABLE}"><li><b data-field="Name"></b>|<i data-field="price"></i>|<i data-field="${STATUS}"></i>|<i data-field="baked-on"></i></li></template></ul>`,
    undefined,
    'nl',
  );

  expect(problems).toEqual([]);
  expect(
    [...body.querySelectorAll('li')].map(li =>
      li.textContent?.replace(/\u00a0/g, ' '),
    ),
  ).toEqual([
    'Rye|€ 4,50|Fresh today|24 december 2026',
    'Brown <b>|€ 3,00|Yesterday|',
    'Air|||',
  ]);
  expect(files['index.html']).not.toMatch(/did:ad|atomic:|data-|<template/);
});

it('sorts, filters and limits the rows', async () => {
  const names = async (options: string) =>
    (
      await build(
        `<template data-each="${TABLE}" ${options}><p data-field="Name"></p></template>`,
      )
    ).body.textContent
      ?.trim()
      .replace('Brown <b>', 'Brown');

  expect(await names('data-sort="Price"')).toBe('BrownRyeAir');
  // Without a price stays last.
  expect(await names('data-sort="-Price"')).toBe('RyeBrownAir');
  expect(await names('data-sort="-Name" data-limit="2"')).toBe('RyeBrown');
  expect(await names('data-where="Status=fresh today"')).toBe('Rye');
  expect(await names('data-where="Status="')).toBe('Air');
});

it('names what is wrong with a reference and shows the rest', async () => {
  const { body, errors } = await build(
    `<h1>Hi</h1>
    <template data-each="${TABLE}" data-where="Status=Stale"><p data-field="Prijs"></p></template>
    <template data-each="${DOCUMENT}"><p></p></template>
    <ul data-each="${TABLE}"></ul>
    <p data-field="Name"></p>
    <img data-file="${id('gone')}" alt="">`,
  );

  expect(body.querySelector('h1')?.textContent).toBe('Hi');
  expect(errors).toHaveLength(6);
  expect(errors[0]).toBe(
    'data-field="Prijs": there is no such column. The columns are: Name, Price, Status, Baked on, Photo, Link.',
  );
  expect(errors[1]).toContain('The options are: Fresh today, Yesterday.');
  expect(errors[2]).toContain('not a table');
  expect(errors[3]).toContain('Put it on a <template>');
  expect(errors[4]).toContain('not inside a data-each or a data-resource');
  expect(errors[5]).toContain('data-file=');
});

it('shows the fields of one resource, a picture and a link', async () => {
  const { body, problems, assets } = await build(
    `<div data-resource="${id('Rye')}"><img data-field="Photo"><a data-field="Link">Mail us</a><a data-field="Link"></a></div>
     <div data-resource="${id('Air')}"><img data-field="Photo"><a data-field="Link">Mail us</a></div>
     <img data-file="${PICTURE}" alt="Bread">`,
  );
  const src = `assets/${HASH}.png`;

  expect(problems).toEqual([]);
  expect(Object.keys(assets)).toEqual([src]);
  expect(
    [...body.querySelectorAll('img')].map(img => [
      img.getAttribute('src'),
      img.getAttribute('alt'),
    ]),
  ).toEqual([
    [src, 'Rye'],
    [src, 'Bread'],
  ]);
  expect([...body.querySelectorAll('a')].map(a => a.outerHTML)).toEqual([
    '<a href="mailto:info@bakery.example">Mail us</a>',
    '<a href="mailto:info@bakery.example">info@bakery.example</a>',
  ]);
});

it('shows a document with its pictures', async () => {
  documentJson.value = {
    type: 'doc',
    content: [
      {
        type: 'heading',
        attrs: { level: 2 },
        content: [{ type: 'text', text: 'Since <1950>' }],
      },
      {
        type: 'image',
        attrs: { src: `https://x.example/download/files/${HASH}`, alt: 'Oven' },
      },
    ],
  };
  const built = await buildWebsite(store, {
    'index.html': page(''),
    'about/index.html': page(`<article data-document="${DOCUMENT}"></article>`),
  });

  expect(built.problems).toEqual([]);
  expect(built.files['about/index.html']).toContain(
    `<article><h2>Since &lt;1950&gt;</h2><img src="../assets/${HASH}.png" alt="Oven"></article>`,
  );
});

it('shows at most a fixed number of rows, and says so', async () => {
  for (let i = 0; i < MAX_ROWS; i++) row(`row${i}x`);
  const { body, warnings } = await build(
    `<template data-each="${TABLE}"><p data-field="Name"></p></template>`,
  );

  expect(body.querySelectorAll('p')).toHaveLength(MAX_ROWS);
  expect(warnings).toEqual([expect.stringContaining('only the first 500')]);
});

it('makes links relative and finds the ones that go nowhere', async () => {
  const built = await buildWebsite(store, {
    'index.html': page(
      '<a href="/about/#team">a</a><a href="/">b</a><a href="#x">c</a><a href="https://example.com/">d</a><a href="/shop/">e</a><a href="did:ad:abc">f</a>',
      '<title>Home</title><link rel="stylesheet" href="/style.css">',
    ),
    'about/index.html': page(
      '<a href="/">a</a><a href="/about/#x">b</a>',
      '<title>About</title><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/other.css">',
    ),
    'style.css': 'a { color: red }',
  });
  const hrefs = (file: string) =>
    [...parseHtml(built.files[file]).querySelectorAll('[href]')].map(element =>
      element.getAttribute('href'),
    );

  expect(hrefs('index.html')).toEqual([
    'style.css',
    'about/index.html#team',
    'index.html',
    '#x',
    'https://example.com/',
    '/shop/',
  ]);
  expect(hrefs('about/index.html')).toEqual([
    '../style.css',
    '/other.css',
    '../index.html',
    '#x',
  ]);
  expect(built.problems.map(({ file, message }) => [file, message])).toEqual([
    ['about/index.html', expect.stringContaining('/other.css')],
    ['index.html', expect.stringContaining('The pages are: /, /about/.')],
    ['index.html', expect.stringContaining('something in the drive')],
  ]);
});

it('takes out scripts, forms and whatever comes from another address', async () => {
  const { files, problems, errors } = await build(`
    <script>alert(1)</script><iframe src="https://evil.example"></iframe>
    <form action="/x"><input name="a"></form>
    <p onclick="alert(1)" style="background:url(https://evil.example/a)">Text</p>
    <a href=" java&#10;script:alert(1)">x</a>
    <img src="https://evil.example/b.png" srcset="https://evil.example/c.png 2x" alt="">
    <svg><script>alert(1)</script><image href="https://evil.example/d"/><use href="#ok"/><rect fill="url(https://evil.example/e)"/><a xlink:href="javascript:alert(1)"><animate attributeName="xlink:href" values="javascript:alert(1)"/></a></svg>
    <style>@import "https://evil.example/f.css"; p{background:u\\72l("https://evil.example/g")} b{background:image-set("https://evil.example/h" 1x)} i{background:url(data:image/png;base64,AA)}</style>
    <noscript><p title="</noscript><img src=x onerror=alert(1)>"></noscript>
    <video poster="//evil.example/i"></video><!-- did:ad:note -->`);
  const html = files['index.html'];

  expect(html).not.toMatch(
    /evil|script|alert|onclick|onerror|<form|<input|<iframe|srcset|<!--|@import/,
  );
  expect(html).toContain('Text');
  expect(html).toContain('url(data:image/png;base64,AA)');
  expect(html).toContain('href="#ok"');
  expect(errors).toEqual([]);
  expect(problems.length).toBeGreaterThan(8);
});

it('gives the same clean result when it is read once more', async () => {
  const { files } = await build(
    '<svg><style><!--</style><img title="--&gt;&lt;img src=x onerror=alert(1)&gt;"></svg><math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=x onerror=alert(1)&gt;">',
  );
  const again = parseHtml(files['index.html']);

  expect(again.querySelector('[onerror]')).toBeNull();
});

it('leaves what cannot be loaded out of style files', async () => {
  const { files, problems } = await buildWebsite(store, {
    'index.html': page(''),
    'style.css':
      '/* url(a) */ .a\\:b::after{content:"url(x)\\2014"} .c{background:url("/photo.png") no-repeat, url(#g)}',
  });

  expect(files['style.css']).toBe(
    '/**/ .a\\:b::after{content:"url(x)\\2014"} .c{background:url("data:,") no-repeat, url(#g)}',
  );
  expect(problems).toEqual([
    {
      level: 'error',
      file: 'style.css',
      message: expect.stringContaining('"/photo.png" does not exist'),
    },
  ]);
});

// The check on the server finds the same in the same websites: see
// `the_app_and_the_server_find_the_same` in `server/src/mcp/website_tests.rs`.
it.each(cases)('finds what the server finds: $name', async website => {
  const { problems } = await buildWebsite(store, website.files);

  expectProblems(problems, website.problems);
});

/** Each of `expected` is there once, and nothing else is. */
function expectProblems(
  found: WebsiteProblem[],
  expected: (typeof cases)[number]['problems'],
) {
  const left = [...found];

  for (const { level, file, says } of expected) {
    const at = left.findIndex(
      problem =>
        problem.level === level &&
        problem.file === file &&
        problem.message.includes(says),
    );
    expect(
      at,
      `${level} in ${file} about ${says}, in ${JSON.stringify(left)}`,
    ).toBeGreaterThan(-1);
    left.splice(at, 1);
  }

  expect(left).toEqual([]);
}

it('warns about a page without a title and a picture without alt', async () => {
  const { problems } = await buildWebsite(store, {
    'about/index.html': page(`<img data-file="${PICTURE}">`, ''),
  });

  expect(problems.map(({ level }) => level)).toEqual([
    'warning',
    'warning',
    'error',
  ]);
  expect(problems[2].message).toContain('no index.html');
});

it('says in edit mode where everything came from, and changes just that text', async () => {
  const source = `<h1>Bread &amp; <em>more</em></h1>
<template data-each="${TABLE}"><p>Fresh: <b data-field="Name"></b></p></template>
<p>
  Bread &amp;
</p><article data-document="${DOCUMENT}"></article>`;
  documentJson.value = { type: 'doc', content: [] };
  const { body } = await build(source, { edit: true });
  const targets = editTargets(body.ownerDocument);
  const texts = targets.flatMap(target =>
    target.kind === 'text' ? [target] : [],
  );

  expect(texts.map(({ node }) => node.data.trim())).toEqual([
    'Bread &',
    'more',
    'Bread &',
  ]);
  expect(texts.map(({ number }) => number)).toEqual([0, 1, 2]);
  const field = body.querySelector(`[${EDIT.property}]`)!;
  expect(field.getAttribute(EDIT.resource)).toBe(
    store.normalizeSubject(id('Rye')),
  );
  expect(field.getAttribute(EDIT.property)).toBe(NAME);
  expect(body.querySelector(`[${EDIT.document}]`)?.tagName).toBe('ARTICLE');

  const change = (index: number, text: string) =>
    replaceSourceText(
      { 'index.html': page(source) },
      {
        file: 'index.html',
        number: texts[index].number,
        source: page(source),
      },
      text,
    )['index.html'];

  // The third text reads the same as the first.
  expect(change(2, 'Cake <3 & tea')).toBe(
    page(source.replace('\n  Bread &amp;\n', '\n  Cake &lt;3 &amp; tea\n')),
  );
  expect(change(0, 'Cake')).toBe(
    page(source.replace('Bread &amp; <em>', 'Cake <em>')),
  );
  expect(change(1, '')).toBe(page(source.replace('more', '')));
});

it('gives pictures no name, which the document would answer to', async () => {
  const { files } = await build(
    '<img name="URL" alt=""><input type="radio" name="tab">',
  );

  expect(files['index.html']).not.toContain('name="URL"');
  expect(files['index.html']).toContain('name="tab"');
});

it('decides itself what can be edited, whatever the page says', async () => {
  const { files } = await buildWebsite(
    store,
    {
      'index.html': page(
        `<p ${EDIT.resource}="${id('Rye')}" ${EDIT.property}="${NAME}">Text</p><article ${EDIT.document}="${id('Rye')}">Text</article>` +
          `<template data-each="${TABLE}" data-limit="1"><p ${EDIT.resource}="${id('elsewhere')}" DATA-EDIT-PROPERTY="${NAME}">Text</p></template>`,
      ),
    },
    { edit: true },
  );

  for (const name of [EDIT.resource, EDIT.property, EDIT.document])
    expect(files['index.html']).not.toContain(name);
});

it('notices a change in what it read, but not that it was read again', async () => {
  const { sources } = await build(
    `<template data-each="${TABLE}" data-limit="1"><p data-field="Name"></p></template>`,
  );
  const onChange = vi.fn();
  const stop = watchSources(store, sources, onChange);
  const announce = (resource: Resource) =>
    (
      store as unknown as {
        eventManager: { emit(event: string, value: unknown): void };
      }
    ).eventManager.emit(StoreEvents.ResourceUpdated, resource);

  announce(store.resources.get(store.normalizeSubject(id('Rye')))!);
  add(id('elsewhere'), { [NAME]: 'Elsewhere' });
  expect(onChange).not.toHaveBeenCalled();

  row('Spelt');
  expect(onChange).toHaveBeenCalledTimes(1);

  const air = store.resources.get(store.normalizeSubject(id('Air')))!;
  air.applyHydratedValues([[NAME, 'Baguette']]);
  announce(air);
  expect(onChange).toHaveBeenCalledTimes(2);

  store.removeResource(id('Spelt'));
  expect(onChange).toHaveBeenCalledTimes(3);

  stop();
  row('Focaccia');
  expect(onChange).toHaveBeenCalledTimes(3);
});
