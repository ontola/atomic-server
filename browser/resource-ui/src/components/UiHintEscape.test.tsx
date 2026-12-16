// @vitest-environment jsdom
// @wc-ignore-file
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { ThemeProvider, type DefaultTheme } from 'styled-components';
import { UiHint } from './UiHint';
import { dismissUiHint, showUiHint } from '../hooks/uiHint';

// The real Popover, unlike UiHint.test.tsx: it keeps Escape from reaching
// document listeners, so the hint has to close through the popover itself.
const theme = {
  colors: { text: '#000', bgBody: '#fff', bg2: '#eee' },
  size: (n = 1) => `${n * 4}px`,
  animation: { duration: '0ms' },
} as unknown as DefaultTheme;

// jsdom has none; Radix measures the arrow and anchor with it.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

afterEach(() => {
  cleanup();
  act(() => dismissUiHint());
});

it('closes the hint on Escape', () => {
  const view = render(
    <ThemeProvider theme={theme}>
      <UiHint target='new-row'>
        <button
          ref={el => {
            if (el) el.getClientRects = () => [{}] as unknown as DOMRectList;
          }}
        >
          New
        </button>
      </UiHint>
    </ThemeProvider>,
  );

  act(() => {
    showUiHint('new-row', 'Make something here');
  });
  expect(view.queryByTestId('ui-hint-new-row')).not.toBeNull();

  fireEvent.keyDown(document.body, { key: 'Escape' });
  expect(view.queryByTestId('ui-hint-new-row')).toBeNull();
});
