// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { convertWebsite, type WebsiteConfigV1 } from './convertWebsite';
import { websiteConfigSchema } from './websiteModel';
import { parseHtml, resolveFile, websitePages } from './websiteSource';

const config: WebsiteConfigV1 = {
  version: 1,
  title: 'Bread & <Co>',
  description: 'Fresh "daily"',
  language: 'nl',
  accent: '#aa5500',
  background: '#fffdf8',
  font: 'serif',
  css: '.special { color: red; }',
  pages: [
    {
      path: '/',
      title: 'Home',
      documents: ['did:ad:doc'],
      media: [{ subject: 'did:ad:photo', alt: 'A "loaf"', caption: 'Rye' }],
      tables: [
        {
          table: 'did:ad:table',
          title: 'Breads',
          layout: 'grid',
          rows: ['did:ad:rye', 'did:ad:brown'],
          columns: [{ property: 'did:ad:price', label: 'Price' }],
        },
      ],
    },
    {
      path: '/about/',
      title: 'About',
      documents: ['did:ad:first', 'did:ad:second'],
      tables: [
        {
          table: 'did:ad:people',
          title: 'Team',
          layout: 'table',
          rows: ['did:ad:anna'],
          columns: [{ property: 'did:ad:name', label: 'Name' }],
        },
      ],
      sections: [
        { kind: 'table', index: 0, span: 'half', className: 'special' },
        { kind: 'document', index: 1, span: 'full', className: '' },
      ],
    },
  ],
};
const { title, files } = convertWebsite(config);
const page = (file: string) => parseHtml(files[file]);

it('makes files a website can have', () => {
  expect(
    websiteConfigSchema.safeParse({ version: 2, title, files }).success,
  ).toBe(true);
  expect(websitePages(files).map(({ path }) => path)).toEqual(['/', '/about/']);
  expect(page('index.html').documentElement.lang).toBe('nl');
  expect(page('index.html').title).toBe('Home · Bread & <Co>');
});

it('keeps what was chosen and nothing more', () => {
  const home = page('index.html');

  // The chosen rows, not the table: that could hold rows that were not public.
  expect(home.querySelector('[data-each]')).toBeNull();
  expect(
    [...home.querySelectorAll('[data-resource]')].map(row => [
      row.getAttribute('data-resource'),
      [...row.querySelectorAll('[data-field]')].map(f =>
        f.getAttribute('data-field'),
      ),
    ]),
  ).toEqual([
    ['did:ad:rye', ['did:ad:price']],
    ['did:ad:brown', ['did:ad:price']],
  ]);
  expect(home.querySelector('img')?.outerHTML).toBe(
    '<img data-file="did:ad:photo" alt="A &quot;loaf&quot;">',
  );
  expect(home.querySelector('figcaption')?.textContent).toBe('Rye');

  // A page with a layout showed only what was in it, in that order.
  expect(
    [
      ...page('about/index.html').querySelectorAll(
        '[data-resource], [data-document]',
      ),
    ].map(
      shown =>
        shown.getAttribute('data-resource') ??
        shown.getAttribute('data-document'),
    ),
  ).toEqual(['did:ad:anna', 'did:ad:second']);
  expect(
    page('about/index.html').querySelector('.span-half.special table'),
  ).not.toBeNull();
});

it('puts the header, the menu and the footer in every page', () => {
  for (const file of ['index.html', 'about/index.html']) {
    const doc = page(file);
    const links = [...doc.querySelectorAll('nav a')];
    expect(
      links.map(a => resolveFile(files, file, a.getAttribute('href')!)),
    ).toEqual(['index.html', 'about/index.html']);
    expect(doc.querySelectorAll('nav [aria-current]')).toHaveLength(1);
    expect(doc.querySelector('footer')?.textContent).toBe('Bread & <Co>');
    expect(
      doc.querySelector('link[rel=stylesheet]')?.getAttribute('href'),
    ).toBe('/style.css');
  }
});

it('puts the theme and the own styles in the style file', () => {
  expect(files['style.css']).toContain('--accent: #aa5500');
  expect(files['style.css']).toContain('--paper: #fffdf8');
  expect(files['style.css']).toContain('Georgia');
  expect(files['style.css']).toContain('.special { color: red; }');
});
