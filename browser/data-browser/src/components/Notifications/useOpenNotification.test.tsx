// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { core, Store, StoreContext } from '@tomic/react';
import { desktopDriveRoute } from '../../helpers/managed/desktopDrive';
import { constructOpenURL } from '../../helpers/navigation';
import { useOpenNotification } from './useOpenNotification';

const local = 'http://localhost:9883';
const cloud = 'https://node.example.com';
const drive = 'atomic:team';
const target = 'atomic:chat';
const navigate = vi.fn();
const showError = vi.hoisted(() => vi.fn());
const setPanelOpen = vi.fn();
const location = { href: '/app/notifications', search: { subject: target } };

vi.mock('../../helpers/managed/desktopDrive', () => ({
  desktopDriveRoute: vi.fn(),
  desktopServers: () => undefined,
}));
vi.mock('../../hooks/useNavigateWithTransition', () => ({
  useNavigateWithTransition: () => navigate,
}));
vi.mock('@tanstack/react-router', () => ({
  useRouter: () => ({ state: { location } }),
}));
vi.mock('../RightPanel/RightPanelContext', () => ({
  useRightPanel: () => ({ setPanelOpen }),
}));
vi.mock('react-hot-toast', () => ({
  default: { error: showError, dismiss: vi.fn() },
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('WebSocket', undefined);
  vi.mocked(desktopDriveRoute).mockReturnValue({ drive });
  location.href = '/app/notifications';
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function setup(status = 200) {
  const store = new Store({ serverUrl: local, connect: false });
  store.setDrive(drive);
  const urls: URL[] = [];
  store.injectFetch(async input => {
    const url = new URL(String(input));
    urls.push(url);
    if (url.origin === local)
      return new Response('DID Resource not found locally', { status: 404 });

    return status === 200
      ? Response.json({ '@id': target, [core.properties.name]: 'Team chat' })
      : new Response(null, { status });
  });
  const { result } = renderHook(() => useOpenNotification(), {
    wrapper: ({ children }) => (
      <StoreContext.Provider value={store}>{children}</StoreContext.Provider>
    ),
  });
  const onOpen = vi.fn();
  const comments = vi.fn(async () => true);
  const open = () => result.current(target, { onOpen, comments });

  return { store, urls, onOpen, comments, open };
}

it('retries a cached inbox miss on the selected host before looking up the comment', async () => {
  const { store, urls, onOpen, comments, open } = setup();
  const cached = await store.fetchResourceFromServer(target);
  expect(cached.error).toBeDefined();
  const gate = Promise.withResolvers<void>();
  const route = { drive, pending: gate.promise, origin: '' };
  vi.mocked(desktopDriveRoute).mockReturnValue(route);
  const opening = open();
  expect(navigate).not.toHaveBeenCalled();
  expect(comments).not.toHaveBeenCalled();
  store.setServerUrl(cloud, { connect: false });
  route.origin = cloud;
  gate.resolve();
  await opening;
  expect(urls.map(url => url.origin)).toEqual([local, cloud]);
  expect(urls[1].searchParams.get('subject')).toBe(target);
  expect((await store.getResource(target)).title).toBe('Team chat');
  expect(onOpen).toHaveBeenCalledOnce();
  expect(navigate).toHaveBeenCalledWith(constructOpenURL(target));
  expect(setPanelOpen).toHaveBeenCalledWith('comments', true);
  await open();
  expect(urls).toHaveLength(2);
});

it('leaves a missing item unread and keeps the inbox open', async () => {
  const { onOpen, comments, open } = setup();
  await open();
  expect(showError).toHaveBeenCalledWith(expect.stringContaining('not found'), {
    id: 'notification-item-missing',
  });
  expect(onOpen).not.toHaveBeenCalled();
  expect(comments).not.toHaveBeenCalled();
  expect(navigate).not.toHaveBeenCalled();
});

it('keeps the normal access request page for a permission error', async () => {
  const { store, open } = setup(403);
  store.setServerUrl(cloud, { connect: false });
  vi.mocked(desktopDriveRoute).mockReturnValue({ drive, origin: cloud });
  await open();
  expect(navigate).toHaveBeenCalledWith(constructOpenURL(target));
  expect(showError).not.toHaveBeenCalled();
});

it('does not send an old target to another drive after switching', async () => {
  const { urls, open } = setup();
  const gate = Promise.withResolvers<void>();
  vi.mocked(desktopDriveRoute).mockReturnValue({
    drive,
    pending: gate.promise,
  });
  const opening = open();
  vi.mocked(desktopDriveRoute).mockReturnValue(undefined);
  gate.resolve();
  await opening;
  expect(urls).toEqual([]);
  expect(navigate).not.toHaveBeenCalled();
  expect(showError).not.toHaveBeenCalled();
});

it('does not replay a pending lookup after another explicit server choice', async () => {
  const { store, urls, open } = setup();
  const gate = Promise.withResolvers<void>();
  vi.mocked(desktopDriveRoute).mockReturnValue({
    drive,
    pending: gate.promise,
  });
  const opening = open();
  store.setServerUrl(cloud, { connect: false });
  gate.resolve();
  await opening;
  expect(urls).toEqual([]);
  expect(navigate).not.toHaveBeenCalled();
});

it('leaves web notifications on the normal navigation path', async () => {
  const { urls, open } = setup();
  vi.mocked(desktopDriveRoute).mockReturnValue(undefined);
  await open();
  expect(urls).toEqual([]);
  expect(navigate).toHaveBeenCalledWith(constructOpenURL(target));
});
