// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { ThemeProvider } from 'styled-components';
import { buildTheme } from '../styling';
import { PeerInvitePage } from './PeerInvitePage';

const DRIVE = 'atomic:shared';
const store = vi.hoisted(() => ({
  resources: new Map([['atomic:shared', { isReady: () => true }]]),
  notifyError: vi.fn(),
}));
const setDrive = vi.hoisted(() => vi.fn());
const listJoinedDrives = vi.hoisted(() => vi.fn());

vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useStore: () => store,
}));
vi.mock('@tomic/lib', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/lib')>()),
  decodeBrowserInvite: () => ({
    drive: 'atomic:shared',
    issuer: 'atomic:agent:host',
    write: true,
  }),
}));
vi.mock('../helpers/AppSettings', () => ({
  useSettings: () => ({ agent: { subject: 'atomic:agent:guest' }, setDrive }),
}));
vi.mock('../helpers/tasks/inviteTask', () => ({
  claimInvitedTask: async () => undefined,
}));
vi.mock('../helpers/joinedDrives', () => ({ listJoinedDrives }));
vi.mock('../helpers/browserPeerSync', () => ({
  PEER_LINK_CHANGED: 'changed',
  nodeSyncsPeers: () => false,
  peerLinkStatus: () => ({ text: '', connected: 1 }),
}));

beforeEach(() => {
  vi.useFakeTimers();
  setDrive.mockClear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const openDrive = async () => {
  render(
    <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
      <PeerInvitePage token='token' />
    </ThemeProvider>,
  );
  fireEvent.click(screen.getByText('Open drive'));
  await act(() => vi.advanceTimersByTimeAsync(3_500));
};

it('opens the drive after it was put on the list', async () => {
  let listed = () => {};
  listJoinedDrives.mockReturnValue(
    new Promise<void>(resolve => (listed = resolve)),
  );
  await openDrive();
  expect(setDrive).not.toHaveBeenCalled();
  await act(async () => listed());
  expect(setDrive).toHaveBeenCalledWith(DRIVE);
});

it('opens the drive anyway when that does not finish', async () => {
  listJoinedDrives.mockReturnValue(new Promise(() => {}));
  await openDrive();
  await act(() => vi.advanceTimersByTimeAsync(2_000));
  expect(setDrive).toHaveBeenCalledWith(DRIVE);
});
