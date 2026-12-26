// @vitest-environment jsdom
// @wc-ignore-file
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Store } from '@tomic/lib';
import { StoreContext } from '@tomic/react';
import { ThemeProvider } from 'styled-components';
import { buildTheme } from '../../styling';
import { setDatabaseBlocked } from '../../helpers/databaseBlocked';
import {
  clearDriveTransferFailure,
  failDriveTransfer,
  noteDriveTransferProgress,
  planDriveTransfers,
  startDriveTransfer,
} from '../../helpers/driveTransfers';
import { SyncActivity } from './SyncActivity';

const agent = { subject: 'me' };
vi.mock('../../helpers/AppSettings', () => ({
  useSettings: () => ({ agent }),
}));

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  setDatabaseBlocked(false);
  vi.useRealTimers();
});

function show() {
  const store = new Store({ serverUrl: 'https://a.example', connect: false });

  return render(
    <StoreContext.Provider value={store}>
      <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
        <SyncActivity />
      </ThemeProvider>
    </StoreContext.Provider>,
  );
}

const settle = () => act(() => vi.advanceTimersByTime(500));
const bar = () => screen.getByRole('progressbar', { name: 'Sync progress' });

it('shows how many drives are done, which one is under way, and no made-up percentage', () => {
  const view = show();
  expect(view.container.textContent).toBe('');

  const drives = ['atomic:one', 'atomic:two', 'atomic:three'].map(
    (drive, i) => ({ drive, name: `Drive ${i + 1}` }),
  );
  let end!: () => void;
  let finish!: () => void;
  act(() => {
    end = planDriveTransfers('me', drives);
    startDriveTransfer('me', 'atomic:one')();
    finish = startDriveTransfer('me', 'atomic:two');
  });
  settle();
  expect(screen.getByRole('status').textContent).toBe(
    'Syncing, 1 of 3 drives done',
  );
  expect(screen.getByText('Now syncing: Drive 2')).toBeTruthy();
  expect(bar().hasAttribute('value')).toBe(false);

  act(() => noteDriveTransferProgress('me', 'atomic:two', 0.5));
  expect(bar().getAttribute('value')).toBe('50');
  // Downloaded: storing it does not say how far it is.
  act(() => noteDriveTransferProgress('me', 'atomic:two', 1));
  expect(bar().hasAttribute('value')).toBe(false);
  expect(screen.getByText(/^Drive 2 is downloaded/)).toBeTruthy();

  act(() => {
    finish();
    end();
  });
  expect(view.container.textContent).toBe('');
});

it('names a drive that failed and tries it again', async () => {
  show();
  const retry = vi.fn(async () => undefined);
  act(() =>
    failDriveTransfer('me', {
      drive: 'atomic:one',
      error: new TypeError('Failed to fetch'),
      retry,
    }),
  );
  const failed = screen.getByTestId('sync-failed');
  // No name known: never the address.
  expect(failed.textContent).toContain('Drive could not be restored');
  expect(failed.textContent).toContain('Check your internet connection');
  expect(failed.textContent).not.toContain('atomic:');

  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(retry).toHaveBeenCalledOnce();
  await act(async () => undefined);
  act(() => startDriveTransfer('me', 'atomic:one')());
  expect(screen.queryByTestId('sync-failed')).toBeNull();
});

it('says that another tab blocks the data until the database answers', () => {
  show();
  act(() => {
    failDriveTransfer('me', {
      drive: 'atomic:held',
      error: new Error('ClientDb unavailable'),
      retry: async () => undefined,
    });
    setDatabaseBlocked(true);
  });
  // One message, not one for every drive that failed because of it.
  expect(screen.getByRole('alert').textContent).toContain(
    'Close the other tabs of this app, then reload this page.',
  );
  act(() => {
    clearDriveTransferFailure('me', 'atomic:held');
    setDatabaseBlocked(false);
  });
  expect(screen.queryByRole('alert')).toBeNull();
});
