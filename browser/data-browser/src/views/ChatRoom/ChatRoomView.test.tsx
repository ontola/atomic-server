// @vitest-environment jsdom
// @wc-ignore-file
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { Agent, core, Store, StoreContext } from '@tomic/react';
import { DropdownPortalContext } from '@tomic/ui/components/Dropdown/dropdownContext';
import { defaultUITheme } from '@tomic/ui/theme';
import { ThemeProvider, type DefaultTheme } from 'styled-components';
import { afterEach, expect, it, vi } from 'vitest';
import { setActionsHost } from '../../embed/hostActions';
import { refreshBlockedPeople } from '../../embed/hostPeople';
import { addToDraft, ChatView } from './ChatRoomView';
import { CommentsAboutContext } from './commentPeople';

const BOB = 'did:ad:agent:Bob';
// jsdom has no layout to scroll.
Element.prototype.scrollIntoView = () => undefined;

const sentry = vi.hoisted(() => ({ enabled: false }));

vi.mock('../../components/ChatMessagesContainer', () => ({
  ChatMessagesContainer: ({ children }: React.PropsWithChildren) => children,
  useShowMessage: () => () => () => undefined,
}));
vi.mock('../../components/datatypes/Markdown', () => ({
  default: ({ text }: { text: string }) => <p>{text}</p>,
}));
vi.mock('../../hooks/useChatLog', () => ({
  useChatLogEntry: () => ({
    key: '1-12345678',
    entry: { t: 'Existing comment', c: 1, a: 'did:ad:agent:Bob' },
  }),
}));
vi.mock('../../components/Presence/PresenceAvatarMenu', () => ({
  PresenceAvatarMenu: () => null,
}));
vi.mock('../ResourceInline', () => ({ ResourceInline: () => null }));
vi.mock('../../helpers/sentry', () => ({
  isErrorReportingEnabled: () => sentry.enabled,
}));
vi.mock('../../components/SideBar/FeedbackButton', () => ({
  ReportDialog: ({ comment }: { comment: string }) => (
    <p role='dialog'>{comment}</p>
  ),
}));

// jsdom has none; the message input watches its width with it.
vi.stubGlobal(
  'ResizeObserver',
  class {
    public observe() {}
    public disconnect() {}
  },
);

afterEach(async () => {
  cleanup();
  sentry.enabled = false;
  setActionsHost(undefined);
  await refreshBlockedPeople();
});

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

it('puts a quote behind an unsent message, on screen or not', async () => {
  const store = new Store({ serverUrl: 'https://example.com', connect: false });
  const open = () =>
    render(
      <StoreContext value={store}>
        <ThemeProvider theme={defaultUITheme as unknown as DefaultTheme}>
          <ChatView
            draftKey='quoted'
            messages={['atomic:log#1-12345678']}
            loading={false}
            onSend={vi.fn()}
          />
        </ThemeProvider>
      </StoreContext>,
    );
  const input = () => screen.getByLabelText<HTMLTextAreaElement>('Chat input');

  addToDraft('quoted', '> One\n\n');
  open();
  expect(input().value).toBe('> One\n\n');
  expect(input().selectionStart).toBe('> One\n\n'.length);

  fireEvent.change(input(), { target: { value: 'Unsent' } });
  act(() => addToDraft('quoted', '> Two\n\n'));
  expect(input().value).toBe('Unsent\n\n> Two\n\n');
  await waitFor(() => expect(document.activeElement).toBe(input()));
  cleanup();

  addToDraft('quoted', '> Three\n\n');
  open();
  expect(input().value).toBe('Unsent\n\n> Two\n\n> Three\n\n');
});

/** Bob's comment on a document, or the same message in a chat. */
async function openBobsMessage(about: string | undefined) {
  const store = new Store({ serverUrl: 'https://example.com', connect: false });
  store.setAgent(await Agent.generateNonExtractable());
  const bob = store.getResourceLoading(BOB, { newResource: true });
  await bob.set(core.properties.name, 'Bob', false);
  await refreshBlockedPeople();
  const portal = document.body.appendChild(document.createElement('div'));
  render(
    <StoreContext value={store}>
      <ThemeProvider theme={defaultUITheme as unknown as DefaultTheme}>
        <DropdownPortalContext value={{ current: portal }}>
          <CommentsAboutContext value={about}>
            <ChatView
              messages={['atomic:log#1-12345678']}
              loading={false}
              onSend={vi.fn()}
            />
          </CommentsAboutContext>
        </DropdownPortalContext>
      </ThemeProvider>
    </StoreContext>,
  );
}

const menu = () => screen.queryByTitle('More actions');

/** The app: keeps the block list, and takes a report. */
function app(blocked: string[] = []) {
  const call = vi.fn(async (method: string, [agent]: unknown[]) => {
    if (method === 'blockedPeople') return [...blocked];
    if (method === 'blockPerson') blocked.push(agent as string);
    if (method === 'unblockPerson') blocked.length = 0;

    return true;
  });
  setActionsHost({ call } as never);

  return call;
}

it("blocks and unblocks a comment's author through the app", async () => {
  const call = app();
  await openBobsMessage('did:ad:doc');
  fireEvent.click(menu()!);
  fireEvent.click(await screen.findByText('Block Bob'));

  await screen.findByText('Comment from a blocked person');
  expect(call).toHaveBeenCalledWith('blockPerson', [BOB, 'Bob']);
  expect(screen.queryByText('Existing comment')).toBeNull();

  fireEvent.click(screen.getByText('Show'));
  expect(screen.getByText('Existing comment')).toBeTruthy();
  fireEvent.click(menu()!);
  fireEvent.click(await screen.findByText('Unblock Bob'));
  await waitFor(() =>
    expect(call).toHaveBeenCalledWith('unblockPerson', [BOB]),
  );
});

it('hides a comment by an author blocked under another spelling', async () => {
  app(['atomic:agent:Bob']);
  await openBobsMessage('did:ad:doc');
  expect(screen.getByText('Comment from a blocked person')).toBeTruthy();
});

it("reports a comment in the app's own dialog", async () => {
  const call = app();
  await openBobsMessage('did:ad:doc');
  fireEvent.click(menu()!);
  fireEvent.click(await screen.findByText('Report comment'));
  expect(call).toHaveBeenCalledWith('reportComment', [
    BOB,
    'Bob',
    'did:ad:doc',
    'atomic:log#1-12345678',
    'Existing comment',
  ]);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

it('reports in the web app where feedback can be sent, and never blocks', async () => {
  sentry.enabled = true;
  await openBobsMessage('did:ad:doc');
  fireEvent.click(menu()!);
  const report = await screen.findByText('Report comment');
  expect(screen.queryByText('Block Bob')).toBeNull();
  fireEvent.click(report);
  await waitFor(() =>
    expect(screen.getByText(/In: did:ad:doc/).textContent).toContain(
      'Existing comment',
    ),
  );
});

it('offers neither without an app or feedback, nor in a chat', async () => {
  await openBobsMessage('did:ad:doc');
  expect(menu()).toBeNull();
  cleanup();

  app([BOB]);
  await openBobsMessage(undefined);
  expect(menu()).toBeNull();
  expect(screen.getByText('Existing comment')).toBeTruthy();
});
