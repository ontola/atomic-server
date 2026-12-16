// @vitest-environment jsdom
// @wc-ignore-file
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  ThemeProvider,
  buildTheme,
} from '../../../resource-ui/test/providers.js';
import { focusItem } from '../helpers/focusedItem';
import { ChatFind, useChatFind } from './ChatFind';
import { ChatMessagesContainer } from './ChatMessagesContainer';

const rows = [
  { id: 'one', text: 'Notes for Tuesday' },
  { id: 'two', text: 'Unrelated' },
  { id: 'three', savedId: 'page#123-00000001', text: 'Tuesday, Tuesday' },
];
const scroll = vi.fn();

function Chat({ scope }: { scope?: string }) {
  const find = useChatFind(scope, rows);

  return (
    <ThemeProvider theme={buildTheme()}>
      <ChatFind find={find} />
      <ChatMessagesContainer activeMatch={find.activeId}>
        {rows.map(row => (
          <div
            key={row.id}
            data-chat-message={row.id}
            ref={el => {
              if (el) el.scrollIntoView = () => scroll(row.id);
            }}
          >
            {row.text}
          </div>
        ))}
      </ChatMessagesContainer>
    </ThemeProvider>
  );
}

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      public observe() {}
      public unobserve() {}
      public disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  focusItem(undefined);
  scroll.mockClear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each(['ctrlKey', 'metaKey'])(
  'finds and cycles through messages with %s + F',
  modifier => {
    const view = render(<Chat scope='a' />);
    fireEvent.keyDown(window, { key: 'f', [modifier]: true });
    const input = screen.getByRole('textbox', { name: 'Find in conversation' });
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: ' TUESday ' } });
    expect(screen.getByRole('status').textContent).toBe('1 / 2');
    expect(scroll).toHaveBeenLastCalledWith('one');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(scroll).toHaveBeenLastCalledWith('three');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(scroll).toHaveBeenLastCalledWith('one');
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(scroll).toHaveBeenLastCalledWith('three');
    fireEvent.change(input, { target: { value: 'missing' } });
    expect(screen.getByRole('status').textContent).toBe('No matches');
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(view.container.querySelector('[data-search-hit]')).toBeNull();
  },
);

it('reveals a saved result by its live ID only in the full chat and clears the highlight', () => {
  vi.useFakeTimers();
  focusItem('page#123-00000001');
  const view = render(<Chat />);
  expect(scroll).not.toHaveBeenCalled();
  view.rerender(<Chat scope='a' />);
  expect(scroll).toHaveBeenCalledWith('three');
  expect(
    screen.getByText('Tuesday, Tuesday').hasAttribute('data-search-hit'),
  ).toBe(true);
  act(() => {
    vi.advanceTimersByTime(3000);
  });
  expect(view.container.querySelector('[data-search-hit]')).toBeNull();
  expect(scroll).toHaveBeenCalledTimes(1);
});
