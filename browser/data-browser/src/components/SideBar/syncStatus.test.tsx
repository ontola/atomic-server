// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { ThemeProvider } from 'styled-components';
import type { StoreSyncStatus } from '@tomic/react';
import { buildTheme } from '../../styling';
import { rememberOriginWithoutNode } from '../../helpers/originNode';
import { getDriveTransfers } from '../../helpers/driveTransfers';
import {
  combineSyncActivity,
  getSyncIcon,
  getSyncLabel,
  hasSyncWarning,
} from './syncStatus';

const APP = 'https://app.example.com';

const status = (serverUrl: string) =>
  combineSyncActivity(
    { serverConnected: false, serverUrl } as StoreSyncStatus,
    getDriveTransfers(undefined),
  );

const show = (serverUrl: string) =>
  render(
    <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
      {getSyncIcon(status(serverUrl))}
    </ThemeProvider>,
  );

afterEach(() => {
  cleanup();
  rememberOriginWithoutNode(undefined);
});

it('says Offline when a server does not answer', () => {
  show(APP);
  expect(screen.getByTitle('Offline')).toBeTruthy();
  expect(getSyncLabel(status(APP))).toBe('Offline');
});

it('does not call a place without a server offline', () => {
  rememberOriginWithoutNode(APP);
  show(APP);
  expect(screen.queryByTitle('Offline')).toBeNull();
  expect(getSyncLabel(status(APP))).toBe('No other device connected');
});

const direct = (devices: number, more: Partial<StoreSyncStatus> = {}) =>
  combineSyncActivity(
    {
      serverConnected: false,
      serverUrl: APP,
      blockedCount: 0,
      pendingDirtyCount: 2,
      ...more,
    } as StoreSyncStatus,
    getDriveTransfers(undefined),
    false,
    devices,
  );

it('says that the drive syncs with another device while no server does', () => {
  for (const without of [APP, undefined]) {
    rememberOriginWithoutNode(without);
    expect(getSyncLabel(direct(1))).toBe('Connected to 1 device');
    expect(getSyncLabel(direct(3))).toBe('Connected to 3 devices');
    const icon = render(
      <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
        {getSyncIcon(direct(1))}
      </ThemeProvider>,
    );
    expect(icon.getByTitle('Connected')).toBeTruthy();
    icon.unmount();
  }
});

it('names changes that could not sync before the connected devices', () => {
  const activity = direct(1, { blockedCount: 4 });
  expect(getSyncLabel(activity)).toContain('4 changes could not sync');
  expect(hasSyncWarning(activity)).toBe(true);
  expect(hasSyncWarning(direct(1))).toBe(false);
  expect(getSyncLabel({ ...direct(1), state: 'blocked' })).toContain('blocks');
});
