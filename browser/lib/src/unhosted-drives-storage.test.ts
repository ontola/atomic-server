import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LEGACY_UNHOSTED_DRIVES_KEY,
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

  it('reads the legacy key and migrates it to the new one', () => {
    localStorage.setItem(LEGACY_UNHOSTED_DRIVES_KEY, JSON.stringify([DRIVE]));

    expect(readStoredUnhostedDrives()).toEqual([DRIVE]);
    expect(localStorage.getItem(UNHOSTED_DRIVES_KEY)).toBe(
      JSON.stringify([DRIVE]),
    );
    expect(localStorage.getItem(LEGACY_UNHOSTED_DRIVES_KEY)).toBeNull();
  });

  it('prefers the new key over a stale legacy one', () => {
    localStorage.setItem(UNHOSTED_DRIVES_KEY, JSON.stringify(['did:ad:new']));
    localStorage.setItem(LEGACY_UNHOSTED_DRIVES_KEY, JSON.stringify([DRIVE]));

    expect(readStoredUnhostedDrives()).toEqual(['did:ad:new']);
  });

  it('counts corrupt values as none', () => {
    localStorage.setItem(UNHOSTED_DRIVES_KEY, '{nope');

    expect(readStoredUnhostedDrives()).toEqual([]);
  });

  it('writes the new key and removes the legacy one', () => {
    localStorage.setItem(LEGACY_UNHOSTED_DRIVES_KEY, JSON.stringify([DRIVE]));
    writeStoredUnhostedDrives(['did:ad:x']);

    expect(localStorage.getItem(UNHOSTED_DRIVES_KEY)).toBe(
      JSON.stringify(['did:ad:x']),
    );
    expect(localStorage.getItem(LEGACY_UNHOSTED_DRIVES_KEY)).toBeNull();
  });

  it('a new Store still treats a drive stored by an older build as unhosted', () => {
    // The store only reads the stored set where there is a `window`.
    vi.stubGlobal('window', new EventTarget());
    localStorage.setItem(LEGACY_UNHOSTED_DRIVES_KEY, JSON.stringify([DRIVE]));
    const store = new Store({ serverUrl: 'https://example.com' });

    expect(store.isUnhostedDrive(DRIVE)).toBe(true);
    expect(localStorage.getItem(UNHOSTED_DRIVES_KEY)).toContain(DRIVE);
  });
});
