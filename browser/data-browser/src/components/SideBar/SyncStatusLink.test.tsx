// @vitest-environment jsdom
// @wc-ignore-file
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Store } from '@tomic/lib';
import { StoreContext } from '@tomic/react';
import { ThemeProvider } from 'styled-components';
import { buildTheme } from '../../styling';
import {
  clearDriveTransferFailure,
  failDriveTransfer,
  startDriveTransfer,
} from '../../helpers/driveTransfers';
import { paths } from '../../routes/paths';
import { DriveLoading } from '../Drives/DriveLoading';
import { SyncStatusLink } from './SyncStatusLink';

const agent = { subject: 'me' };
vi.mock('../../helpers/AppSettings', () => ({
  useSettings: () => ({ agent }),
}));
vi.mock('@tanstack/react-router', async original => ({
  ...(await original<typeof import('@tanstack/react-router')>()),
  Link: ({
    to,
    hash,
    children,
    ...props
  }: { to: string; hash?: string } & React.ComponentProps<'a'>) => (
    <a href={hash ? `${to}#${hash}` : to} {...props}>
      {children}
    </a>
  ),
}));

const connected = vi.hoisted(() => new Map<string, number>());
vi.mock('../../helpers/browserPeerSync', () => ({
  PEER_LINK_CHANGED: 'atomic-peer-link-changed',
  peerLinkStatus: (drive: string) => ({
    text: '',
    connected: connected.get(drive) ?? 0,
  }),
}));

let store: Store;

afterEach(cleanup);

/** Every place that shows the status, next to each other. */
function showAll() {
  store = new Store({ serverUrl: 'https://a.example', connect: false });
  act(() => store.setServerConnected(true));
  render(
    <StoreContext.Provider value={store}>
      <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
        <SyncStatusLink place='icon' />
        <SyncStatusLink place='sidebar' />
        <DriveLoading place='menu' list syncing />
        <DriveLoading place='page' syncing />
      </ThemeProvider>
    </StoreContext.Provider>,
  );
}

const links = () => screen.getAllByRole('link');
const icons = () =>
  links().map(link => link.querySelector('svg')!.innerHTML.slice(0, 60));

it('shows the same icon, words and way to Sync in every place', () => {
  showAll();

  const same = (words: string) => {
    const [button, ...lines] = links();
    expect(new Set(icons()).size).toBe(1);
    expect(button.getAttribute('aria-label')).toContain(words);
    expect(lines.map(line => line.lastChild?.textContent)).toEqual([
      words,
      words,
      words,
    ]);
    expect(links().map(link => link.getAttribute('href'))).toEqual(
      links().map(() => paths.sync),
    );
  };

  let finish!: () => void;
  act(() => {
    finish = startDriveTransfer('me', 'atomic:one');
  });
  same('Syncing…');
  const busy = icons()[0];
  expect(screen.getAllByTestId('sync-spinner')).toHaveLength(4);

  act(() => {
    finish();
    failDriveTransfer('me', {
      drive: 'atomic:one',
      error: new Error('no'),
      retry: async () => undefined,
    });
  });
  same('Not all drives could be restored');
  expect(icons()[0]).not.toBe(busy);

  act(() => {
    clearDriveTransferFailure('me', 'atomic:one');
    store.setServerConnected(false);
  });
  same('Offline');
});

it('says so when a device connects to the open drive, and only to that one', () => {
  showAll();
  act(() => {
    store.setDrive('atomic:one');
    store.setServerConnected(false);
  });

  const connect = (drive: string) =>
    act(() => {
      connected.set(drive, 1);
      window.dispatchEvent(new Event('atomic-peer-link-changed'));
    });

  connect('atomic:other');
  expect(links()[0].title).toBe('Sync: Offline');
  connect('atomic:one');
  expect(links()[0].title).toBe('Sync: Connected to 1 device');
});
