// @vitest-environment jsdom
// @wc-ignore-file
import { act, renderHook } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { Store } from '@tomic/lib';
import { StoreContext } from '@tomic/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startDriveTransfer } from '../../helpers/driveTransfers';
import { useDriveActivity } from './DriveLoading';

vi.mock('loro-crdt/web', () => import('loro-crdt/nodejs'));
vi.mock('../../helpers/AppSettings', () => ({
  useSettings: () => ({ agent: undefined }),
}));

const DRIVE = 'atomic:drive';
let store: Store;

beforeEach(() => {
  vi.useFakeTimers();
  store = new Store({ serverUrl: 'https://node.example', connect: false });
  store.setDrive(DRIVE);
});
afterEach(() => vi.useRealTimers());

const show = (drive = DRIVE) => {
  const { result } = renderHook(() => useDriveActivity(drive), {
    wrapper: ({ children }: { children: ReactNode }) =>
      createElement(StoreContext.Provider, { value: store }, children),
  });

  return () => {
    const { fetching, unreachable, filling } = result.current;

    return { fetching, unreachable, filling };
  };
};

const known = { fetching: false, unreachable: false, filling: false };

it('knows nothing until the server is reached and the first sync is done', () => {
  const now = show();
  expect(now()).toEqual({ fetching: true, unreachable: true, filling: false });

  act(() => store.setServerConnected(true));
  expect(now()).toEqual({ ...known, fetching: true });

  act(() => void store.startDriveSync(DRIVE));
  expect(now()).toEqual({ ...known, fetching: true, filling: true });

  act(() => store.finishDriveSync(DRIVE, 0, 1));
  expect(now()).toEqual(known);

  // A later reconcile is not the drive filling up, and a lost connection
  // does not undo what this session already has.
  act(() => void store.startDriveSync(DRIVE));
  expect(now()).toEqual({ ...known, fetching: true });
  act(() => store.finishDriveSync(DRIVE, 0, 2));
  act(() => store.setServerConnected(false));
  expect(now()).toEqual(known);
});

it('stops waiting when the sync fails or never starts', () => {
  const now = show();
  act(() => store.setServerConnected(true));
  act(() => store.failDriveSync(DRIVE, 'refused'));
  expect(now()).toEqual(known);

  store = new Store({ serverUrl: 'https://node.example', connect: false });
  store.setDrive(DRIVE);
  const silent = show();
  act(() => store.setServerConnected(true));
  expect(silent().fetching).toBe(true);
  act(() => vi.advanceTimersByTime(10_000));
  expect(silent()).toEqual(known);
});

it('never waits for a server on an unhosted drive, except while it is transferred', () => {
  store.registerUnhostedDrive(DRIVE);
  const now = show();
  expect(now()).toEqual(known);

  let finish = () => {};
  act(() => {
    finish = startDriveTransfer(undefined, DRIVE);
  });
  expect(now()).toEqual({ ...known, fetching: true, filling: true });
  act(() => finish());
  expect(now()).toEqual(known);
});
