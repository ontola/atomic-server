// @vitest-environment jsdom
// @wc-ignore-file
import { act, cleanup, render } from '@testing-library/react';
import { core, dataBrowser, StoreEvents } from '@tomic/react';
import toast from 'react-hot-toast';
import { ThemeProvider } from 'styled-components';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setHostInFront } from '../../helpers/embedMode';
import { buildTheme } from '../../styling';
import { MessageNotifier } from './MessageNotifier';

const mocks = vi.hoisted(() => ({
  embedded: false,
  current: 'did:ad:doc' as string | undefined,
  panel: undefined as string | undefined,
  listeners: new Set<(resource: unknown) => void>(),
  record: vi.fn(async (..._args: unknown[]) => 'did:ad:n'),
  readAbout: vi.fn(async (..._args: unknown[]) => undefined),
  offer: vi.fn(() => true),
  showOs: vi.fn(),
  shares: [] as unknown[],
  openShared: vi.fn(async (..._args: unknown[]) => undefined),
  openTarget: vi.fn((_target: string, opts: { onOpen: () => void }) =>
    opts.onOpen(),
  ),
}));

const ME = 'did:ad:agent:me';
const BOB = 'did:ad:agent:bob';
const ROOM = 'did:ad:room';

const resourceOf = (subject: string) => ({
  title: subject,
  get: () => (subject === ROOM ? [dataBrowser.classes.chatroom] : []),
  getCreatedBy: () => ME,
});

vi.mock('@tomic/react', async original => ({
  ...(await original<object>()),
  useCurrentAgent: () => [{ subject: ME }],
  useStore: () => fakeStore,
}));
vi.mock('../../helpers/embedMode', async original => ({
  ...(await original<object>()),
  isEmbedded: () => mocks.embedded,
}));
vi.mock('../../helpers/useCurrentSubject', () => ({
  useCurrentSubject: () => [mocks.current],
}));
vi.mock('../RightPanel/RightPanelContext', () => ({
  useRightPanel: () => ({ activePanel: mocks.panel }),
}));
vi.mock('../Presence/FollowContext', () => ({ useFollow: () => ({}) }));
vi.mock('../Presence/AgentAvatar', () => ({ AgentAvatar: () => null }));
vi.mock('./useOpenNotification', () => ({
  useOpenNotification: () => mocks.openTarget,
}));
vi.mock('../../hooks/usePrivateDrive', () => ({
  usePrivateDrive: () => ({ privateDrive: 'did:ad:home' }),
}));
vi.mock('../../hooks/usePrivateDriveList', () => ({
  usePrivateDriveList: () => [[]],
}));
vi.mock('../../helpers/notifications/shares', () => ({
  fetchShares: async () => mocks.shares,
}));
vi.mock('../../helpers/inviteHostDrive', () => ({
  openShared: mocks.openShared,
}));
vi.mock('../../helpers/notifications/inbox', () => ({
  ACCESS_GRANTED: 'access-granted',
  markReadAbout: mocks.readAbout,
  recordNotification: mocks.record,
}));
vi.mock('../../helpers/notifications/osNotifications', () => ({
  shouldOfferOsNotifications: mocks.offer,
  showOsNotification: mocks.showOs,
  declineOsNotifications: vi.fn(),
  turnOnOsNotifications: vi.fn(),
}));

const fakeStore = {
  normalizeSubject: (s: string) => s,
  isUnhostedSubject: () => false,
  subscribeLive: () => () => undefined,
  getResource: async (s: string) => resourceOf(s),
  on: (event: string, listener: (resource: unknown) => void) => {
    if (event === StoreEvents.ResourceUpdated) mocks.listeners.add(listener);

    return () => mocks.listeners.delete(listener);
  },
};

let entries = 0;

/** Bob writes in a chat, or in the comments on `about`. */
async function bobWrites(where: { parent?: string; about?: string }) {
  const key = `${(++entries).toString(16)}-12345678`;
  const props: Record<string, unknown> = {
    [core.properties.isA]: [dataBrowser.classes.chatLog],
    [core.properties.parent]: where.parent ?? 'did:ad:comments',
    [dataBrowser.properties.about]: where.about,
  };
  const stable: Record<string, unknown> = {
    subject: `did:ad:log${entries}`,
    get: (prop: string) => props[prop],
    getCreatedAt: () => Date.now(),
    getCreatedBy: () => BOB,
    listChatLogEntries: () => [
      { key, entry: { a: BOB, t: 'hoi', c: Date.now() + 1000 } },
    ],
  };
  // As a Resource: its own `stable` gives itself.
  stable.stable = stable;

  await act(async () => {
    mocks.listeners.forEach(listener => listener({ stable }));
    await vi.advanceTimersByTimeAsync(10);
  });
}

let toasts: { mock: { calls: unknown[][] } };

beforeEach(() => {
  vi.useFakeTimers();
  toasts = vi.spyOn(toast, 'custom').mockReturnValue('id');
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  mocks.embedded = false;
  mocks.panel = undefined;
  mocks.current = 'did:ad:doc';
  mocks.shares = [];
});

it('tells about a chat message in the web app, and keeps it in the Inbox', async () => {
  render(<MessageNotifier />);
  await bobWrites({ parent: ROOM });
  expect(mocks.record).toHaveBeenCalledTimes(1);
  expect(mocks.record.mock.calls[0][2]).toMatchObject({
    kind: 'chat',
    about: ROOM,
  });
  expect(toasts.mock.calls).toHaveLength(1);
});

it('leaves telling and the Inbox to the phone inside the Flutter app', async () => {
  mocks.embedded = true;
  render(<MessageNotifier />);
  await bobWrites({ parent: ROOM });
  await bobWrites({ about: 'did:ad:other' });
  // In the background, and back.
  vi.mocked(document.hasFocus).mockReturnValue(false);
  await bobWrites({ parent: ROOM });
  vi.mocked(document.hasFocus).mockReturnValue(true);
  act(() => void window.dispatchEvent(new Event('focus')));

  expect(mocks.record).not.toHaveBeenCalled();
  expect(mocks.showOs).not.toHaveBeenCalled();
  expect(toasts.mock.calls).toHaveLength(0);
});

it.each([false, true])(
  'reads what the Inbox says about the open page (embedded: %s)',
  async embedded => {
    mocks.embedded = embedded;
    mocks.panel = 'comments';
    render(<MessageNotifier />);
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(mocks.readAbout).toHaveBeenCalledTimes(1);
    expect(mocks.readAbout.mock.calls[0][2]).toBe('did:ad:doc');

    // A comment that arrives while it is on screen is kept as read, so that a
    // phone that looks later does not tell it. A copy of another device is
    // read too.
    await bobWrites({ about: 'did:ad:doc' });
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(mocks.readAbout).toHaveBeenCalledTimes(2);
    expect(mocks.record).toHaveBeenCalledTimes(1);
    expect(mocks.record.mock.calls[0][2]).toMatchObject({
      kind: 'comment',
      about: 'did:ad:doc',
      read: true,
    });
    expect(toasts.mock.calls).toHaveLength(0);
  },
);

it('does not keep a chat message that you see arrive', async () => {
  mocks.current = ROOM;
  render(<MessageNotifier />);
  await bobWrites({ parent: ROOM });
  expect(mocks.record).not.toHaveBeenCalled();
  expect(toasts.mock.calls).toHaveLength(0);
});

const share = (commit: string, at: number) => ({
  subject: 'did:ad:household',
  name: 'Household',
  by: BOB,
  at,
  commit,
});

it('tells what was shared, once, and lists it only when opened', async () => {
  mocks.shares = [share('atomic:commit:1', Date.now() + 1000)];
  render(<MessageNotifier />);
  await act(() => vi.advanceTimersByTimeAsync(130_000));

  expect(mocks.record).toHaveBeenCalledTimes(1);
  expect(mocks.record.mock.calls[0][2]).toMatchObject({
    source: 'atomic:commit:1',
    about: 'did:ad:household',
    kind: 'access-granted',
    actor: BOB,
    title: 'Someone shared Household with you',
    body: 'Household',
  });
  expect(toasts.mock.calls).toHaveLength(1);
  // Neither being told nor having the thing open is opening the notification.
  mocks.current = 'did:ad:household';
  act(() => void window.dispatchEvent(new Event('focus')));
  expect(mocks.openShared).not.toHaveBeenCalled();

  const draw = toasts.mock.calls[0][0] as (t: object) => React.ReactNode;
  render(
    <ThemeProvider theme={buildTheme(false, '#4C6FA5')}>
      {draw({ id: 'id' })}
    </ThemeProvider>,
  )
    .getByRole('button')
    .click();
  expect(mocks.openShared).toHaveBeenCalledWith(fakeStore, 'did:ad:household');
});

it('puts what was shared while the app was closed in the Inbox alone', async () => {
  mocks.shares = [share('atomic:commit:2', 1000)];
  render(<MessageNotifier />);
  await act(() => vi.advanceTimersByTimeAsync(10));
  expect(mocks.record).toHaveBeenCalledTimes(1);
  expect(toasts.mock.calls).toHaveLength(0);
});

it('leaves shares to the Flutter app inside it', async () => {
  mocks.embedded = true;
  mocks.shares = [share('atomic:commit:3', Date.now() + 1000)];
  render(<MessageNotifier />);
  await act(() => vi.advanceTimersByTimeAsync(130_000));
  expect(mocks.record).not.toHaveBeenCalled();
});

// Last: a host that spoke once goes before the focus for good.
it('goes by what the app says, as a web view has no focus before a tap', async () => {
  mocks.embedded = true;
  mocks.panel = 'comments';
  vi.mocked(document.hasFocus).mockReturnValue(false);
  render(<MessageNotifier />);
  act(() => setHostInFront(true));
  await bobWrites({ about: 'did:ad:doc' });
  expect(mocks.record).toHaveBeenCalledTimes(1);
  expect(mocks.record.mock.calls[0][2]).toMatchObject({ read: true });

  // Under another page of the app, or with the app in the background.
  act(() => setHostInFront(false));
  vi.mocked(document.hasFocus).mockReturnValue(true);
  await bobWrites({ about: 'did:ad:doc' });
  expect(mocks.record).toHaveBeenCalledTimes(1);

  // Back on it: what came in meanwhile is read.
  await act(() => vi.advanceTimersByTimeAsync(5000));
  mocks.readAbout.mockClear();
  act(() => setHostInFront(true));
  await act(() => vi.advanceTimersByTimeAsync(10));
  expect(mocks.readAbout).toHaveBeenCalledTimes(1);
});
