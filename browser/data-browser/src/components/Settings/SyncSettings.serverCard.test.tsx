// @vitest-environment jsdom
// @wc-ignore-file
import React from 'react';
import type { DriveSyncStatus } from '@tomic/lib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { ThemeProvider } from 'styled-components';
import { buildTheme } from '../../styling';

let store: Record<string, unknown>;

vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useStore: () => store,
}));

vi.mock('../../components/HostingHint', () => ({
  HostingHint: () => <small data-testid='hosting-hint'>hint</small>,
}));

const { ServerCard } = await import('./SyncSettings');

const SERVER = 'https://node1.atomic.place';
const DRIVE = 'did:ad:free-drive';

function renderCard({
  managed,
  refused,
  cloudEnrolled,
  sync = { syncing: false },
  server = SERVER,
}: {
  managed: boolean;
  refused: boolean;
  cloudEnrolled: boolean | null;
  sync?: DriveSyncStatus;
  server?: string;
}) {
  store = {
    isUnhostedDrive: () => false,
    isLiveSyncedDrive: () => true,
    isDriveRefusedByServer: () => refused,
    getDriveSyncStatus: vi.fn(() => sync),
    disconnect: vi.fn(),
    reconnect: vi.fn(),
  };

  return render(
    <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
      <ServerCard
        server={server}
        status={
          {
            serverUrl: SERVER,
            drive: DRIVE,
            serverConnected: true,
          } as never
        }
        managedInfo={{ managed, nodeId: null, portalUrl: null } as never}
        cloudHosted={false}
        cloudEnrolled={cloudEnrolled}
        serverStatus='synced'
        hasWorkingLocalStore
        nodeUsage={null}
        quotaBytes={null}
        serverNodeId={null}
        onSwitch={() => undefined}
        onRemove={() => undefined}
      />
    </ThemeProvider>,
  );
}

const checkbox = () =>
  screen.queryByRole('checkbox', { name: 'Sync this drive with this server' });

afterEach(cleanup);

it('shows confirmed history and open changes together on the active server', () => {
  const timestamp = Date.UTC(2026, 10, 5, 9);
  const when = new Date(timestamp).toLocaleString('en', {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
  const sync = {
    syncing: false,
    lastSuccessfulSync: { drive: DRIVE, timestamp, count: 21 },
    pendingDirtyCount: 2,
    blockedCount: 1,
  };
  const options = {
    managed: false,
    refused: false,
    cloudEnrolled: false,
    sync,
  };
  const active = renderCard(options);
  expect(store.getDriveSyncStatus).toHaveBeenCalledWith(
    DRIVE,
    expect.objectContaining({ drive: DRIVE }),
  );
  expect(active.container.textContent).toContain(`Last server sync ${when}`);
  expect(active.container.textContent).toContain('2 changes pending');
  expect(active.container.textContent).toContain('1 change blocked');
  active.unmount();

  const other = renderCard({ ...options, server: 'https://other.example.com' });
  expect(store.getDriveSyncStatus).not.toHaveBeenCalled();
  expect(other.container.textContent).not.toMatch(
    /Last server sync|pending|blocked/,
  );
});

describe('the server card for a drive the managed node does not host', () => {
  it.each([
    ['refused by the node', true, null],
    ['not enrolled by the account', false, false],
  ])('says it lives on the devices when %s', (_, refused, cloudEnrolled) => {
    renderCard({ managed: true, refused, cloudEnrolled });

    expect(checkbox()).toBeNull();
    expect(screen.queryByText('Not hosted here')).toBeNull();
    expect(screen.queryByText(/refuses its changes/)).toBeNull();
    expect(screen.getByText(/not stored on this server/)).toBeTruthy();
    expect(screen.getByTestId('hosting-hint')).toBeTruthy();
  });

  it('shows nothing about hosting while the enrollment is unknown', () => {
    renderCard({ managed: true, refused: false, cloudEnrolled: null });

    expect(screen.queryByText(/not stored on this server/)).toBeNull();
    expect(screen.queryByTestId('hosting-hint')).toBeNull();
  });

  it('keeps the switch and the refusal for a self-hosted server', () => {
    renderCard({ managed: false, refused: true, cloudEnrolled: false });

    expect(checkbox()).toBeTruthy();
    expect(screen.getByText(/refuses its changes/)).toBeTruthy();
    expect(screen.getByText('Not hosted here')).toBeTruthy();
    expect(screen.queryByText(/not stored on this server/)).toBeNull();
  });
});
