// @vitest-environment jsdom
// @wc-ignore-file
import React from 'react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ThemeProvider, type DefaultTheme } from 'styled-components';
import { Store, StoreContext } from '@tomic/react';
import Markdown from '@tomic/resource-ui/components/datatypes/Markdown';
import { BasicMessage } from './BasicMessage';

// The real link needs the app's navigation around it.
vi.mock('@tomic/resource-ui/components/AtomicLink', () => ({
  AtomicLink: ({
    href,
    children,
  }: React.PropsWithChildren<{ href?: string }>) => (
    <a href={href}>{children}</a>
  ),
}));

afterEach(cleanup);

const theme = {
  size: (n = 1) => `${n * 8}px`,
  radius: '4px',
  margin: 1,
  colors: { bg1: '#eee', bg2: '#ddd', textLight: '#666', main: '#00f' },
} as unknown as DefaultTheme;

const store = new Store({
  serverUrl: 'https://home.example',
  connect: false,
});

const wrap = (node: React.ReactNode) =>
  render(
    <StoreContext.Provider value={store}>
      <ThemeProvider theme={theme}>{node}</ThemeProvider>
    </StoreContext.Provider>,
  );

const TEXT = [
  'Here you go ![chart](https://evil.test/p.png?d=abc)',
  '',
  '![own](https://home.example/download/files/a.png)',
].join('\n');

it('shows a remote image in an assistant message as a link, not an image', () => {
  const view = wrap(<BasicMessage text={TEXT} />);
  const sources = [...view.container.querySelectorAll('img')].map(i => i.src);

  expect(sources).toEqual(['https://home.example/download/files/a.png']);

  const link = view.getByText('https://evil.test/p.png?d=abc');
  expect(link.closest('a')?.getAttribute('href')).toBe(
    'https://evil.test/p.png?d=abc',
  );
});

it('still loads a remote image in a document', () => {
  const view = wrap(<Markdown text={TEXT} />);
  const sources = [...view.container.querySelectorAll('img')].map(i => i.src);

  expect(sources).toContain('https://evil.test/p.png?d=abc');
});
