// @vitest-environment jsdom

import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useLiveOutsideSelectedDrive } from './useLiveOutsideSelectedDrive';

const SELECTED = 'did:ad:mine';
const OTHER = 'did:ad:shared';
const PAGE = 'did:ad:page';
const UNHOSTED = 'did:ad:on-this-device';

const held = new Map<string, number>();
let selected: string | undefined = SELECTED;

const store = {
  normalizeSubject: (subject: string) => subject,
  getServerUrl: () => 'http://localhost:9883',
  isUnhostedDrive: (drive: string) => drive === UNHOSTED,
  subscribeLive: vi.fn((subject: string) => {
    held.set(subject, (held.get(subject) ?? 0) + 1);

    return () => held.set(subject, (held.get(subject) ?? 1) - 1);
  }),
};

vi.mock('@tomic/react', () => ({
  useStore: () => store,
  useDrive: () => [selected],
  useResource: () => undefined,
}));

const live = () =>
  [...held].filter(([, count]) => count > 0).map(([subject]) => subject);

describe('useLiveOutsideSelectedDrive', () => {
  beforeEach(() => {
    held.clear();
    store.subscribeLive.mockClear();
    selected = SELECTED;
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
});
