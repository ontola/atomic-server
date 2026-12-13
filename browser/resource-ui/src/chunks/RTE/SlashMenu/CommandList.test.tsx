// @vitest-environment jsdom
// @wc-ignore-file
import { createRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { ThemeProvider, type DefaultTheme } from 'styled-components';
import { CommandList, type CommandListRefType } from './CommandList';
import type { SuggestionItem } from '../types';

afterEach(cleanup);
// jsdom has no layout.
Element.prototype.scrollIntoView = () => undefined;

const theme = {
  colors: { text: '#000', bg: '#fff', main: '#00f', textLight: '#777' },
  radius: '4px',
  boxShadowSoft: 'none',
} as unknown as DefaultTheme;

const item = (id: string): SuggestionItem => ({
  id,
  title: id,
  icon: () => null,
  command: () => undefined,
});

const key = (k: string) => new KeyboardEvent('keydown', { key: k });

describe('CommandList', () => {
  it('keeps the highlighted item selected when results arrive later', () => {
    const command = vi.fn();
    const ref = createRef<CommandListRefType>();
    const list = (items: SuggestionItem[]) => (
      <ThemeProvider theme={theme}>
        <CommandList ref={ref} items={items} command={command} />
      </ThemeProvider>
    );
    // People first; the user moves to the second one.
    const { rerender } = render(
      list([item('Michiel de Jong'), item('Michiel van den Ingh')]),
    );
    act(() => void ref.current!.onKeyDown(key('ArrowDown')));

    // Search hits arrive: one more person and documents, in a new array.
    rerender(
      list([
        item('Michiel de Jong'),
        item('Michiel Hoekstra'),
        item('Michiel van den Ingh'),
        item('Notes about Michiel'),
      ]),
    );
    act(() => void ref.current!.onKeyDown(key('Enter')));

    expect(command).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'Michiel van den Ingh' }),
    );
  });

  it('selects the first item when the highlighted one is gone', () => {
    const command = vi.fn();
    const ref = createRef<CommandListRefType>();
    const list = (items: SuggestionItem[]) => (
      <ThemeProvider theme={theme}>
        <CommandList ref={ref} items={items} command={command} />
      </ThemeProvider>
    );
    const { rerender } = render(list([item('a'), item('b')]));
    act(() => void ref.current!.onKeyDown(key('ArrowDown')));
    rerender(list([item('c'), item('d')]));
    act(() => void ref.current!.onKeyDown(key('Enter')));

    expect(command).toHaveBeenCalledWith(expect.objectContaining({ id: 'c' }));
  });
});
