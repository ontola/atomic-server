// @vitest-environment jsdom
// @wc-ignore-file
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from 'styled-components';
import { buildTheme } from '../../styling';

let store: Record<string, unknown>;

vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useStore: () => store,
}));

vi.mock('../../helpers/managed/accountProviders', async importOriginal => ({
  ...(await importOriginal<object>()),
  getCloudServerPrice: async () => '€12/month',
}));
const openExternal = vi.hoisted(() => vi.fn());
vi.mock('../../helpers/openExternal', () => ({ openExternal }));

const { CloudServerOffer, ServerCard } = await import('./SyncSettings');
const { CloudServerUpgrade } = await import('../Cloud/CloudServerUpgrade');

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

it('keeps the switch and the refusal for a self-hosted server', () => {
  renderCard({ managed: false, refused: true, cloudEnrolled: false });

  expect(checkbox()).toBeTruthy();
  expect(screen.getByText(/refuses its changes/)).toBeTruthy();
  expect(screen.getByText('Not hosted here')).toBeTruthy();
});

it('offers Cloud Server for this drive, with the price of the service', async () => {
  render(
    <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
      <CloudServerOffer
        tagline='Our servers can read it.'
        points={['Search across everything']}
        upgrade={
          <CloudServerUpgrade
            portal='https://atomic.place'
            drive={DRIVE}
            driveName='Plans'
          />
        }
      />
    </ThemeProvider>,
  );

  expect(screen.getByText('Search across everything')).toBeTruthy();
  expect(await screen.findByText('From €12 per month')).toBeTruthy();
  // Nothing syncs with this server, so there is nothing to disconnect.
  expect(screen.queryByRole('button', { name: 'Disconnect' })).toBeNull();

  fireEvent.click(
    screen.getByRole('button', { name: 'Upgrade to Cloud Server' }),
  );
  expect(openExternal).toHaveBeenCalledWith(
    'https://atomic.place/cloud-server?drive=did%3Aad%3Afree-drive&name=Plans',
  );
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
