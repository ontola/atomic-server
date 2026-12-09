// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { getLocalServerOrigin } from './tauri';

afterEach(() => vi.unstubAllGlobals());

it('uses the port provided by the embedded node', () => {
  vi.stubGlobal('window', {
    __TAURI_INTERNALS__: {},
    __ATOMIC_EMBEDDED_NODE_PORT__: 9892,
  });

  expect(getLocalServerOrigin()).toBe('http://localhost:9892');
});

it('uses the default port with an older native shell', () => {
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });

  expect(getLocalServerOrigin()).toBe('http://localhost:9883');
});

it('uses the page origin in a browser', () => {
  expect(getLocalServerOrigin()).toBe(window.location.origin);
});
