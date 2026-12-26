// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { ThemeProvider } from 'styled-components';
import type { StoreSyncStatus } from '@tomic/react';
import { buildTheme } from '../../styling';
import { rememberOriginWithoutNode } from '../../helpers/originNode';
import { getDriveTransfers } from '../../helpers/driveTransfers';
import { combineSyncActivity, getSyncIcon, getSyncLabel } from './syncStatus';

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
  expect(getSyncLabel(status(APP))).toBe('No server connected');
});
