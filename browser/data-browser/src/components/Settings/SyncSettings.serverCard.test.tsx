// @vitest-environment jsdom
// @wc-ignore-file
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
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
  driveServer = SERVER,
}: {
  managed: boolean;
  refused: boolean;
  cloudEnrolled: boolean | null;
  driveServer?: string;
}) {
  const onSwitch = vi.fn();
  store = {
    isUnhostedDrive: () => false,
    isLiveSyncedDrive: () => driveServer === SERVER,
    routeOf: () => ({ at: 'server', url: driveServer }),
    isDriveRefusedByServer: () => refused,
    disconnect: vi.fn(),
    reconnect: vi.fn(),
  };

  render(
    <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
      <ServerCard
        server={SERVER}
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
        onSwitch={onSwitch}
        onRemove={() => undefined}
      />
    </ThemeProvider>,
  );

  return onSwitch;
}

const checkbox = () =>
  screen.queryByRole('checkbox', { name: 'Sync this drive with this server' });

afterEach(cleanup);

describe('the server card for a drive the managed node does not host', () => {
  it.each([
    ['refused by the node', true, null],
    ['not enrolled by the account', false, false],
  ])('does not claim active hosting when %s', (_, refused, cloudEnrolled) => {
    renderCard({ managed: true, refused, cloudEnrolled });

    expect(checkbox()).toBeNull();
    expect(screen.queryByText('Not hosted here')).toBeNull();
    expect(screen.queryByText(/refuses its changes/)).toBeNull();
    expect(
      screen.getByText(/does not report active hosting for this drive/),
    ).toBeTruthy();
    expect(screen.getByTestId('hosting-hint')).toBeTruthy();
  });

  it('shows nothing about hosting while the enrollment is unknown', () => {
    renderCard({ managed: true, refused: false, cloudEnrolled: null });

    expect(
      screen.queryByText(/does not report active hosting for this drive/),
    ).toBeNull();
    expect(screen.queryByTestId('hosting-hint')).toBeNull();
  });

  it('keeps the switch and the refusal for a self-hosted server', () => {
    renderCard({ managed: false, refused: true, cloudEnrolled: false });

    expect(checkbox()).toBeTruthy();
    expect(screen.getByText(/refuses its changes/)).toBeTruthy();
    expect(screen.getByText('Not hosted here')).toBeTruthy();
    expect(
      screen.queryByText(/does not report active hosting for this drive/),
    ).toBeNull();
  });
});

it('can take over a drive that waits for another server', () => {
  const props = { managed: false, refused: false, cloudEnrolled: null };
  renderCard(props);
  expect(screen.queryByRole('button', { name: 'Switch' })).toBeNull();
  cleanup();

  const onSwitch = renderCard({
    ...props,
    driveServer: 'https://dead.example',
  });
  fireEvent.click(screen.getByRole('button', { name: 'Switch' }));
  expect(onSwitch).toHaveBeenCalledWith(SERVER);
});
