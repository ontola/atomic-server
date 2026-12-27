// @vitest-environment jsdom
// @wc-ignore-file
import { expect, it } from 'vitest';
import { markdownContents } from './markdownContents.js';

const A = 'https://example.com/a.png';

it.each([
  ['inline', `Look: ![a](${A} "title")`],
  ['by reference', `![a][b]\n\n[b]: ${A}`],
  ['in a footnote', `a[^1]\n\n[^1]: ![a](${A})`],
  ['next to HTML', `a <span>![a](${A})</span>`],
  ['with entities', `![a](&#104;ttps://example.com/a.png)`],
  ['in HTML, as the editor shows it', `<p>a <img src="${A}"> b</p>`],
  ['in code that a cut can open', `\`![a](${A})\nb\``],
])('finds an image %s', (_, markdown) => {
  expect(markdownContents(markdown).images).toContain(A);
});

it('finds what it mentions, unless GFM makes that a link', () => {
  const mention = (id: string) =>
    markdownContents(`Ask [@id="${id}" label="Ann"]`).mentions;

  expect(mention('atomic:ann')).toEqual(['atomic:ann']);
  expect(mention('https:/example.com/ann')).toEqual(['https:/example.com/ann']);
  expect(mention('https://example.com/ann')).toEqual([]);
});

it.each([
  `[a](${A}) <${A}> ${A}`,
  `![a](/b.png) and [a](${A})`,
  `\`[a](${A})\``,
])('a link is neither: %s', markdown => {
  const { images, mentions } = markdownContents(markdown);
  expect([...images, ...mentions]).not.toContain(A);
});
