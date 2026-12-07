import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  UNHOSTED_DRIVES_KEY,
  readStoredUnhostedDrives,
  writeStoredUnhostedDrives,
} from './unhosted-drives-storage.js';
import { Store } from './store.js';

const DRIVE = 'did:ad:abc';

describe('persisted unhosted drives', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps the historical key that older builds and rollbacks read', () => {
    expect(UNHOSTED_DRIVES_KEY).toBe('atomic.localOnlyDrives');
  });

  it('counts a corrupt value as none', () => {
    localStorage.setItem(UNHOSTED_DRIVES_KEY, '{nope');

    expect(readStoredUnhostedDrives()).toEqual([]);
  });

  it('writes under the historical key', () => {
    writeStoredUnhostedDrives([DRIVE]);

    expect(localStorage.getItem('atomic.localOnlyDrives')).toBe(
      JSON.stringify([DRIVE]),
    );
  });

  it('a new Store honours a value written by an older build', () => {
    // The store only reads the stored set where there is a `window`.
    vi.stubGlobal('window', new EventTarget());
    localStorage.setItem('atomic.localOnlyDrives', JSON.stringify([DRIVE]));
    const store = new Store({ serverUrl: 'https://example.com' });

    expect(store.isUnhostedDrive(DRIVE)).toBe(true);
  });

  it('an older build reads what a new Store registers', () => {
    vi.stubGlobal('window', new EventTarget());
    const store = new Store({ serverUrl: 'https://example.com' });
    store.registerUnhostedDrive(DRIVE);

    const stored = JSON.parse(
      localStorage.getItem('atomic.localOnlyDrives') ?? '[]',
    ) as string[];

    expect(stored).toHaveLength(1);
    expect(store.isUnhostedDrive(stored[0])).toBe(true);
  });
});
