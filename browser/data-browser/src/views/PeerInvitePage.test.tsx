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
const rights = vi.hoisted(() => ({ edit: true }));
const store = vi.hoisted(() => ({
  resources: new Map([
    [
      'atomic:shared',
      { isReady: () => true, canWrite: async () => [rights.edit, undefined] },
    ],
  ]),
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
  rights.edit = true;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const show = () =>
  act(async () => {
    render(
      <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
        <PeerInvitePage token='token' />
      </ThemeProvider>,
    );
  });

const openDrive = async () => {
  await show();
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

it('asks to join when the person can only read the drive so far', async () => {
  rights.edit = false;
  await show();
  expect(screen.queryByText('Open drive')).toBeNull();
  expect(screen.getByText('Join drive')).toBeTruthy();
  rights.edit = true;
  await act(() => vi.advanceTimersByTimeAsync(500));
  expect(screen.getByText('Open drive')).toBeTruthy();
});
