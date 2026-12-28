// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { startDriveTransfer } from '../helpers/driveTransfers';
import { useLiveOutsideSelectedDrive } from './useLiveOutsideSelectedDrive';

const SELECTED = 'did:ad:mine';
const OTHER = 'did:ad:shared';
const PAGE = 'did:ad:page';
const UNHOSTED = 'did:ad:on-this-device';
const AGENT = 'did:ad:agent:me';
const unhosted = new Set([UNHOSTED]);

const held = new Map<string, number>();
let selected: string | undefined = SELECTED;

const store = {
  normalizeSubject: (subject: string) => subject,
  getServerUrl: () => 'http://localhost:9883',
  isUnhostedDrive: (drive: string) => unhosted.has(drive),
  subscribeLive: vi.fn((subject: string) => {
    held.set(subject, (held.get(subject) ?? 0) + 1);

    return () => held.set(subject, (held.get(subject) ?? 1) - 1);
  }),
};

vi.mock('@tomic/react', () => ({
  useStore: () => store,
  useDrive: () => [selected],
  useCurrentAgent: () => [{ subject: AGENT }],
  useResource: () => undefined,
}));

const live = () =>
  [...held].filter(([, count]) => count > 0).map(([subject]) => subject);

describe('useLiveOutsideSelectedDrive', () => {
  beforeEach(() => {
    held.clear();
    store.subscribeLive.mockClear();
    selected = SELECTED;
    unhosted.clear();
    unhosted.add(UNHOSTED);
  });

  it('holds the page and its drive while a page of another drive is open', () => {
    const { unmount } = renderHook(() =>
      useLiveOutsideSelectedDrive(PAGE, OTHER),
    );

    expect(live().sort()).toEqual([OTHER, PAGE].sort());

    unmount();

    expect(live()).toEqual([]);
  });

  it('holds nothing for a page of the selected drive', () => {
    renderHook(() => useLiveOutsideSelectedDrive(PAGE, SELECTED));

    expect(store.subscribeLive).not.toHaveBeenCalled();
  });

  it('holds nothing for a drive no server hosts', () => {
    renderHook(() => useLiveOutsideSelectedDrive(PAGE, UNHOSTED));

    expect(store.subscribeLive).not.toHaveBeenCalled();
  });

  it('holds nothing while the drive is unknown', () => {
    renderHook(() => useLiveOutsideSelectedDrive(PAGE, undefined));

    expect(store.subscribeLive).not.toHaveBeenCalled();
  });

  it('lets go once the drive of the page is selected', () => {
    const { rerender } = renderHook(() =>
      useLiveOutsideSelectedDrive(PAGE, OTHER),
    );

    expect(live().length).toBe(2);

    selected = OTHER;
    rerender();

    expect(live()).toEqual([]);
  });

  // A Cloud Vault restore on a second device puts the drive in the store, and
  // only then finds out that no server hosts it. A SUB sent in between is
  // refused (#3359, vault-mocked.spec.ts).
  it('waits for a drive that is arriving to know whether a server hosts it', () => {
    const { rerender } = renderHook(() =>
      useLiveOutsideSelectedDrive(OTHER, OTHER),
    );

    expect(live()).toEqual([OTHER]);

    let finish: (ok: boolean) => void = () => undefined;
    act(() => {
      finish = startDriveTransfer(AGENT, OTHER);
    });

    expect(live()).toEqual([]);

    // The drive is in the store now, before the restore registers it.
    rerender();

    expect(live()).toEqual([]);

    unhosted.add(OTHER);
    act(() => finish(true));

    expect(live()).toEqual([]);
    expect(store.subscribeLive).toHaveBeenCalledTimes(2);
  });

  it('holds a hosted drive once it has arrived', () => {
    let finish: (ok: boolean) => void = () => undefined;
    act(() => {
      finish = startDriveTransfer(AGENT, OTHER);
    });
    renderHook(() => useLiveOutsideSelectedDrive(PAGE, OTHER));

    expect(store.subscribeLive).not.toHaveBeenCalled();

    act(() => finish(true));

    expect(live().sort()).toEqual([OTHER, PAGE].sort());
  });
});
