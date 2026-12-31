// @vitest-environment jsdom
// @wc-ignore-file
import { act, cleanup, render, screen } from '@testing-library/react';
import { Store, StoreContext } from '@tomic/react';
import { defaultUITheme } from '@tomic/ui/theme';
import { ThemeProvider, type DefaultTheme } from 'styled-components';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { focusItem } from '../../helpers/focusedItem';
import { ChatView } from './ChatRoomView';

vi.mock('../../components/datatypes/Markdown', () => ({
  default: ({ text }: { text: string }) => <p>{text}</p>,
}));
vi.mock('../../hooks/useChatLog', () => ({
  useChatLogEntry: (id: string) => ({
    key: id.split('#')[1],
    entry: { t: id, c: 1, a: 'did:ad:agent:Bob' },
  }),
}));
vi.mock('../../components/Presence/PresenceAvatarMenu', () => ({
  PresenceAvatarMenu: () => null,
}));
vi.mock('../ResourceInline', () => ({ ResourceInline: () => null }));

// jsdom has no layout: every message is 100px high, in a list of 300px.
const ROW = 100;
const VIEW = 300;
const rowsIn = (el: Element) => [...el.querySelectorAll('[data-entry-key]')];
const tops = new WeakMap<Element, number>();
let resized: (() => void)[] = [];

const stubs: PropertyDescriptorMap = {
  clientHeight: { configurable: true, get: () => VIEW },
  scrollHeight: {
    configurable: true,
    get(this: Element) {
      return Math.max(VIEW, rowsIn(this).length * ROW);
    },
  },
  scrollTop: {
    configurable: true,
    get(this: Element) {
      return tops.get(this) ?? 0;
    },
    set(this: Element, top: number) {
      const to = Math.max(0, Math.min(top, this.scrollHeight - VIEW));
      if (to === this.scrollTop) return;
      tops.set(this, to);
      this.dispatchEvent(new Event('scroll'));
    },
  },
  scrollTo: {
    configurable: true,
    value(this: Element, { top }: { top: number }) {
      this.scrollTop = top;
    },
  },
  scrollIntoView: {
    configurable: true,
    value(this: Element) {
      const list = scroller();
      list.scrollTop = rowsIn(list).indexOf(this) * ROW - (VIEW - ROW) / 2;
    },
  },
};

const scroller = () =>
  document.querySelector('[data-radix-scroll-area-viewport]')!;

const ids = (from: number, to: number) =>
  Array.from(
    { length: to - from },
    (_, i) => `did:ad:log#${from + i}-12345678`,
  );

const store = new Store({ serverUrl: 'https://example.com', connect: false });

const chat = (messages: string[]) => (
  <StoreContext value={store}>
    <ThemeProvider theme={defaultUITheme as unknown as DefaultTheme}>
      <ChatView messages={messages} loading={false} onSend={vi.fn()} />
    </ThemeProvider>
  </StoreContext>
);

/** Whether a message is inside the part of the list that shows. */
function isInView(id: string): boolean {
  const list = scroller();
  const row = rowsIn(list).findIndex(
    r => r.getAttribute('data-entry-key') === id.split('#')[1],
  );
  const top = row * ROW;

  return (
    row >= 0 && top >= list.scrollTop && top + ROW <= list.scrollTop + VIEW
  );
}

/** The observers run, as after a change of layout. */
const layOut = () =>
  act(async () => {
    resized.forEach(callback => callback());
  });

beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperties(Element.prototype, stubs);
  resized = [];
  vi.stubGlobal(
    'ResizeObserver',
    class {
      public constructor(callback: (entries: unknown[]) => void) {
        resized.push(() => callback([]));
      }
      public observe() {}
      public unobserve() {}
      public disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  focusItem(undefined);
  vi.useRealTimers();
  vi.unstubAllGlobals();

  for (const name of Object.keys(stubs)) {
    Reflect.deleteProperty(Element.prototype, name);
  }
});

const wait = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

it('stays at the older comment it was opened at', async () => {
  const [, , , target] = ids(0, 20);
  focusItem(target);
  const { rerender } = render(chat(ids(0, 20)));
  await layOut();
  expect(isInView(target)).toBe(true);

  // Also once the highlight is gone, and when somebody says something.
  await wait(4000);
  rerender(chat(ids(0, 21)));
  await layOut();
  expect(isInView(target)).toBe(true);
});

it('stays at it while the messages load in parts', async () => {
  const [target] = ids(20, 21);
  focusItem(target);
  const { rerender } = render(chat([]));
  // So short that its end is in view.
  rerender(chat(ids(20, 23)));
  await layOut();
  // More after it, then more before it.
  rerender(chat(ids(20, 40)));
  await layOut();
  expect(isInView(target)).toBe(true);
  rerender(chat(ids(0, 40)));
  await layOut();
  expect(isInView(target)).toBe(true);
});

it('jumps from the bottom of an open chat', async () => {
  const [target] = ids(3, 4);
  render(chat(ids(0, 20)));
  await layOut();
  expect(isInView(ids(19, 20)[0])).toBe(true);
  act(() => focusItem(target));
  await layOut();
  expect(isInView(target)).toBe(true);
});

it('follows new messages after it was opened at the newest', async () => {
  const [newest, next] = ids(19, 21);
  focusItem(newest);
  const { rerender } = render(chat(ids(0, 20)));
  await layOut();
  expect(isInView(newest)).toBe(true);
  await wait(4000);
  rerender(chat(ids(0, 21)));
  await layOut();
  expect(isInView(next)).toBe(true);
});

it('follows again once the reader scrolls down to the end', async () => {
  const [target, next] = [ids(3, 4)[0], ids(20, 21)[0]];
  focusItem(target);
  const { rerender } = render(chat(ids(0, 20)));
  await layOut();
  await wait(4000);
  scroller().dispatchEvent(new Event('wheel', { bubbles: true }));
  act(() => {
    scroller().scrollTop = scroller().scrollHeight;
  });
  rerender(chat(ids(0, 21)));
  await layOut();
  expect(isInView(next)).toBe(true);
});

it('opens at the newest message when it was opened for none', async () => {
  const { rerender } = render(chat(ids(0, 20)));
  expect(isInView(ids(19, 20)[0])).toBe(true);
  rerender(chat(ids(0, 21)));
  await layOut();
  expect(isInView(ids(20, 21)[0])).toBe(true);
  expect(screen.getByLabelText('Chat input')).toBeTruthy();
});

it('fits the input again once the page has a width', async () => {
  let width = 0;
  const size = { configurable: true, get: () => width };
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(VIEW);
  Object.defineProperty(HTMLTextAreaElement.prototype, 'offsetWidth', size);
  // The placeholder wraps at every letter without a width.
  Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', {
    configurable: true,
    get: () => (width ? 40 : 400),
  });

  try {
    render(chat([]));
    const input = screen.getByRole('textbox');
    expect(input.style.height).toBe('400px');
    width = 300;
    await layOut();
    await wait(20);
    expect(input.style.height).toBe('40px');
  } finally {
    Reflect.deleteProperty(HTMLTextAreaElement.prototype, 'offsetWidth');
    Reflect.deleteProperty(HTMLTextAreaElement.prototype, 'scrollHeight');
    vi.restoreAllMocks();
  }
});
