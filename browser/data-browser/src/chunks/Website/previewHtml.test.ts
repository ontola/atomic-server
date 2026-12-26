// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { linkedPage, previewHtml } from './previewHtml';
import { parseHtml } from './websiteSource';

const POLICY = 'meta[http-equiv="Content-Security-Policy"]';

it('makes one document of a page, its styles and its pictures', () => {
  const doc = parseHtml(
    previewHtml(
      {
        files: {
          'index.html': '',
          'about/index.html':
            '<link rel="stylesheet" href="../style.css"><img src="../assets/a.png"><a href="../index.html">Home</a><a href="#team">Team</a><a href="https://example.com">Elsewhere</a>',
          'style.css': 'a::after { content: "</style><b>" }',
        },
      },
      'about/index.html',
      { 'assets/a.png': 'blob:picture' },
    ),
  );
  const [home, team, elsewhere] = doc.querySelectorAll('a');

  expect(doc.querySelector('style')?.textContent).toContain('content:');
  expect(doc.querySelector('b')).toBeNull();
  expect(doc.querySelector('img')?.getAttribute('src')).toBe('blob:picture');
  // A link loads an empty page that names the page, without a click handler.
  expect(home.getAttribute('href')).toBe('about:blank#/');
  expect(linkedPage({ URL: 'about:blank#/' } as Document)).toBe('/');
  expect(linkedPage({ URL: 'about:srcdoc' } as Document)).toBeUndefined();
  expect(team.getAttribute('href')).toBe('about:srcdoc#team');
  expect(elsewhere.getAttribute('href')).toBe('about:srcdoc#-');
  expect(doc.head.querySelector(POLICY)?.getAttribute('content')).toContain(
    "default-src 'none'",
  );
});

it('has no way out in a drawing either, and reads no styles as markup there', () => {
  const doc = parseHtml(
    previewHtml(
      {
        files: {
          'index.html':
            '<svg><a xlink:href="https://example.com"><text>Out</text></a><a href="https://example.com"><text>Out</text></a><link rel="stylesheet" href="style.css"></link></svg>',
          'style.css': '<img src="x">',
        },
      },
      'index.html',
      {},
    ),
  );

  expect(doc.documentElement.outerHTML).not.toContain('example.com');
  expect(doc.querySelector('img')).toBeNull();
});

it('shows a version of the first renderer, with a note instead of its search', () => {
  const doc = parseHtml(
    previewHtml(
      {
        files: {
          'index.html': '',
          'about/index.html':
            '<head><meta http-equiv="Content-Security-Policy" content="script-src *"><base href="../"></head><body><img src="/assets/a.png"><a href="index.html">Home</a><iframe class="snapshot-view" sandbox="allow-scripts" src="search-view.html"></iframe><script src="website-runtime.js"></script>',
        },
      },
      'about/index.html',
      { 'assets/a.png': 'blob:picture' },
    ),
  );

  expect(doc.querySelector('script, iframe, base')).toBeNull();
  expect(doc.querySelectorAll(POLICY)).toHaveLength(1);
  expect(doc.querySelector('p')?.textContent).toContain('Search works');
  expect(doc.querySelector('img')?.getAttribute('src')).toBe('blob:picture');
  expect(doc.querySelector('a')?.getAttribute('href')).toBe('about:blank#/');
});

it('opens what is folded away, and hides the scrollbar, while editing', () => {
  const files = {
    'index.html': '<details name="a"><summary>More</summary>Text</details>',
  };
  const details = (edit: boolean) =>
    parseHtml(previewHtml({ files }, 'index.html', {}, edit)).querySelector(
      'details',
    )!;

  expect(details(false).open).toBe(false);
  expect(details(true).open).toBe(true);
  expect(details(true).ownerDocument.head.innerHTML).toContain('scrollbar');
});
