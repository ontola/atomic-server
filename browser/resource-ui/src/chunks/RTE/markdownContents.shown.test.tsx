// @vitest-environment jsdom
// @wc-ignore-file
import { expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { Store } from '@tomic/lib';
import { StoreContext } from '@tomic/react';
import { buildTheme, ThemeProvider } from '../../../test/providers';
import Markdown from '../../components/datatypes/Markdown.js';
import { CUT_LENGTHS } from '../../helpers/markdown.js';
import { markdownContents } from './markdownContents.js';

vi.mock(
  '../../components/datatypes/markdown/MarkdownMention.js',
  async load => ({
    ...(await load<object>()),
    Mention: ({ id }: { id: string }) => <i data-mention={id} />,
  }),
);

const A = 'https://example.com/a.png';
const M = '[@id="https:/example.com/a.png" label="Ann"]';
const B = `[b]: ${A}\n\n`;

/** Code that starts before the cut at `length` and ends after it. */
const cutInCode = (what: string, length: number, before = '') => {
  const start = `${before}\`${what} `;

  return `${start}${'x'.repeat(length - start.length)}\ny\``;
};

function shown(text: string, maxLength: (typeof CUT_LENGTHS)[number] | null) {
  const { container } = render(
    <StoreContext.Provider value={new Store({ connect: false })}>
      <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
        <Markdown text={text} maxLength={maxLength} />
      </ThemeProvider>
    </StoreContext.Provider>,
  );
  const all = (selector: string, name: string) =>
    [...container.querySelectorAll(selector)].map(
      each => each.getAttribute(name) ?? '',
    );
  const found = {
    images: all('img', 'src'),
    mentions: all('[data-mention]', 'data-mention'),
  };
  cleanup();

  return found;
}

it.each([
  ['a picture after math', `${B}$\`$ ![a][b] $\`$`],
  ['a mention after math', `$\`$ ${M} $\`$`],
  ...CUT_LENGTHS.flatMap(length => [
    [`a reference, cut at ${length}`, cutInCode('![a][b]', length, B)],
    [`a short reference, cut at ${length}`, cutInCode('![b]', length, B)],
    [`a mention, cut at ${length}`, cutInCode(M, length)],
    [
      `an escaped bracket, cut at ${length}`,
      cutInCode(`![a\\]b](${A})`, length),
    ],
    [`brackets, cut at ${length}`, cutInCode(`![a[c]b](${A})`, length)],
    [
      `an entity, cut at ${length}`,
      cutInCode('![a](&#104;ttps://example.com/a.png)', length),
    ],
    [
      `an open tag, cut at ${length}`,
      `${B}a <span title="![a][b] ${'x'.repeat(length)}\ny">`,
    ],
  ]),
])('finds what is shown of %s', (_, text) => {
  const { images, mentions } = markdownContents(text);
  const all = [null, ...CUT_LENGTHS].map(length => shown(text, length));

  // Or this text would show nothing to find.
  expect(all.flatMap(each => [...each.images, ...each.mentions])).not.toEqual(
    [],
  );

  for (const each of all) {
    expect(images).toEqual(expect.arrayContaining(each.images));
    expect(mentions).toEqual(expect.arrayContaining(each.mentions));
  }
});
