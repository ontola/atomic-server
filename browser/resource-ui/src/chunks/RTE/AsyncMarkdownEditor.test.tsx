// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { Store, StoreContext } from '@tomic/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildTheme, ThemeProvider } from '../../../test/providers';
import AsyncMarkdownEditor from './AsyncMarkdownEditor';

const USER_AGENTS = {
  WebKitGTK:
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
  Chrome:
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
};

beforeEach(() => {
  // jsdom has no layout, and focusing scrolls the caret into view.
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  Element.prototype.getClientRects = () => [] as unknown as DOMRectList;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it.each(
  Object.entries(USER_AGENTS).flatMap(([browser, userAgent]) =>
    [
      ['a list', '## Problem\n\n- run `scan`'],
      ['a code block', '```\nscan\n```'],
      ['a table', '| a | b |\n| - | - |\n| 1 | 2 |'],
      ['a paragraph', 'scan'],
    ].map(([ending, text]) => [browser, ending, userAgent, text]),
  ),
)('opens focused in %s on a text ending in %s', async (_, __, agent, text) => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(agent);
  const onChange = vi.fn();
  render(
    <StoreContext.Provider value={new Store({ connect: false })}>
      <ThemeProvider theme={buildTheme()}>
        <AsyncMarkdownEditor
          autoFocus
          initialContent={text}
          onChange={onChange}
        />
      </ThemeProvider>
    </StoreContext.Provider>,
  );
  const element = await screen.findByTestId('markdown-editor');
  const { editor } = element as HTMLElement & { editor: Editor };

  // Stays false when the autofocus throws; the bubble menu waits for it.
  await waitFor(() => expect(editor.isInitialized).toBe(true));
  await waitFor(() => expect(document.activeElement).toBe(element));

  expect(editor.state.doc.lastChild?.type.name).toBe('paragraph');
  expect(editor.can().undo()).toBe(false);
  expect(onChange).not.toHaveBeenCalled();
});
