// @vitest-environment jsdom
// @wc-ignore-file
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { Agent, Store, StoreContext } from '@tomic/react';
import { defaultUITheme } from '@tomic/ui/theme';
import { ThemeProvider, type DefaultTheme } from 'styled-components';
import { afterEach, expect, it, vi } from 'vitest';
import { ChatView } from './ChatRoomView';

vi.mock('../../components/ChatMessagesContainer', () => ({
  ChatMessagesContainer: ({ children }: React.PropsWithChildren) => children,
}));
vi.mock('../../components/datatypes/Markdown', () => ({
  default: ({ text }: { text: string }) => <p>{text}</p>,
}));
vi.mock('../../hooks/useChatLog', () => ({
  useChatLogEntry: () => ({
    key: '1-12345678',
    entry: { t: 'Existing comment', c: 1 },
  }),
}));

afterEach(cleanup);

it.each([
  { inlineComments: true, signedIn: false, canCompose: false },
  { inlineComments: true, signedIn: true, canCompose: true },
  { inlineComments: false, signedIn: false, canCompose: true },
])(
  'keeps messages readable with inlineComments=$inlineComments and signedIn=$signedIn',
  async ({ inlineComments, signedIn, canCompose }) => {
    const store = new Store({
      serverUrl: 'https://example.com',
      connect: false,
    });
    if (signedIn) store.setAgent(await Agent.generateNonExtractable());
    render(
      <StoreContext value={store}>
        <ThemeProvider theme={defaultUITheme as unknown as DefaultTheme}>
          <ChatView
            inlineComments={inlineComments}
            messages={['atomic:log#1-12345678']}
            loading={false}
            onSend={vi.fn()}
          />
        </ThemeProvider>
      </StoreContext>,
    );
    expect(screen.getByText('Existing comment')).toBeTruthy();
    expect(!!screen.queryByLabelText('Chat input')).toBe(canCompose);
    expect(!!screen.queryByTitle('Reply to this message')).toBe(canCompose);
  },
);

it('keeps an unsent message per draft key until it is sent (#2009)', async () => {
  const store = new Store({ serverUrl: 'https://example.com', connect: false });
  store.setAgent(await Agent.generateNonExtractable());
  const onSend = vi.fn().mockResolvedValue(undefined);
  const open = (draftKey: string) =>
    render(
      <StoreContext value={store}>
        <ThemeProvider theme={defaultUITheme as unknown as DefaultTheme}>
          <ChatView
            key={draftKey}
            draftKey={draftKey}
            messages={['atomic:log#1-12345678']}
            loading={false}
            onSend={onSend}
          />
        </ThemeProvider>
      </StoreContext>,
    );
  const input = () => screen.getByLabelText<HTMLTextAreaElement>('Chat input');

  open('a');
  fireEvent.change(input(), { target: { value: 'Unsent' } });
  cleanup();

  open('b');
  expect(input().value).toBe('');
  cleanup();

  open('a');
  expect(input().value).toBe('Unsent');
  expect(input().selectionStart).toBe('Unsent'.length);
  fireEvent.keyDown(input(), { key: 'Enter' });
  await waitFor(() =>
    expect(onSend).toHaveBeenCalledWith('Unsent', undefined, undefined),
  );
  cleanup();

  open('a');
  expect(input().value).toBe('');
});
