// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ThemeProvider } from 'styled-components';
import toast from 'react-hot-toast';
import {
  getVirtualDriveStatus,
  startVirtualDrive,
  stopVirtualDrive,
} from '../../helpers/virtualDrive';
import { buildTheme } from '../../styling';
import { VirtualDriveSettings } from './VirtualDriveSettings';

vi.mock('../../helpers/virtualDrive');
vi.mock('react-hot-toast', () => ({ default: { error: vi.fn() } }));

const mounted = { running: true, mounted: true, mount_path: '/AtomicDrive' };
const unmounted = { running: true, mounted: false, mount_path: null };
const stopped = { running: false, mounted: false, mount_path: null };

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

function showSettings() {
  render(
    <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
      <VirtualDriveSettings />
    </ThemeProvider>,
  );
}

it('refreshes after a failed stop and lets the user retry the final flush', async () => {
  vi.mocked(getVirtualDriveStatus)
    .mockResolvedValueOnce(mounted)
    .mockResolvedValueOnce(unmounted);
  vi.mocked(stopVirtualDrive)
    .mockRejectedValueOnce('Final flush failed')
    .mockResolvedValueOnce(stopped);

  showSettings();
  await screen.findByRole('button', { name: 'Open' });
  fireEvent.click(screen.getByRole('button', { name: 'Turn off' }));
  const status = await screen.findByRole('status');
  expect(status.textContent).toContain(
    'The folder is unmounted. The virtual drive service is still running.',
  );
  expect(screen.getByRole('button', { name: 'Mount folder' })).toBeTruthy();
  expect(toast.error).toHaveBeenCalledWith('Final flush failed');
  expect(screen.queryByRole('button', { name: 'Open' })).toBeNull();
  expect(screen.queryByText('/AtomicDrive', { exact: false })).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Stop service' }));
  await screen.findByRole('button', { name: 'Turn on' });
  expect(screen.queryByRole('status')).toBeNull();
  expect(stopVirtualDrive).toHaveBeenCalledTimes(2);
  expect(startVirtualDrive).not.toHaveBeenCalled();
});

it('can remount a running drive after it was unmounted', async () => {
  vi.mocked(getVirtualDriveStatus).mockResolvedValue(unmounted);
  vi.mocked(startVirtualDrive).mockResolvedValue(mounted);

  showSettings();
  fireEvent.click(await screen.findByRole('button', { name: 'Mount folder' }));
  await screen.findByRole('button', { name: 'Open' });
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.getByRole('button', { name: 'Turn off' })).toBeTruthy();
  expect(startVirtualDrive).toHaveBeenCalledOnce();
  expect(stopVirtualDrive).not.toHaveBeenCalled();
});
