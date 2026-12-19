// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isClientDbEnabled, setClientDbEnabled } from './clientDbMode';
import { serverURLStorage } from './serverURLStorage';

describe('the browser database at startup', () => {
  afterEach(() => {
    localStorage.clear();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  function desktop(hosted: boolean) {
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    vi.stubGlobal('__ATOMIC_EMBEDDED_NODE_PORT__', 9892);
    vi.stubEnv('VITE_ATOMIC_HOSTED_DISTRIBUTION', String(hosted));
  }

  it.each([true, false])(
    'uses the embedded node without OPFS in Tauri (hosted = %s)',
    hosted => {
      desktop(hosted);
      expect(isClientDbEnabled()).toBe(false);
      serverURLStorage.set('http://localhost:9892/', true);
      expect(isClientDbEnabled()).toBe(false);
    },
  );

  it('keeps the hosted cache when the user chose a different server', () => {
    desktop(true);
    serverURLStorage.set('https://data.example.com', true);
    expect(isClientDbEnabled()).toBe(true);
    setClientDbEnabled(false);
    expect(isClientDbEnabled()).toBe(false);
  });

  it('leaves old drive registrations untouched and respects a manual opt-in', () => {
    desktop(true);
    const drives = JSON.stringify(['atomic:existing']);
    localStorage.setItem('atomic.localOnlyDrives', drives);
    expect(isClientDbEnabled()).toBe(false);
    setClientDbEnabled(true);
    expect(isClientDbEnabled()).toBe(true);
    expect(localStorage.getItem('atomic.localOnlyDrives')).toBe(drives);
  });

  it('enables OPFS in a browser unless explicitly disabled', () => {
    expect(isClientDbEnabled()).toBe(true);
    setClientDbEnabled(false);
    expect(isClientDbEnabled()).toBe(false);
  });
});
