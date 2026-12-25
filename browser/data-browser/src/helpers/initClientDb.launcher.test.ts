import { expect, it, vi } from 'vitest';

vi.mock('@tomic/lib/client-db.worker.js?url', () => ({ default: 'worker.js' }));
vi.mock('./wasmUrls', () => ({
  wasmJsUrl: () => 'wasm.js',
  compiledAtomicWasm: async () => undefined,
}));

import { windowClientDbOptions } from './initClientDb';
import { paths } from '../routes/paths';

it('keeps a leader timeout in the desktop launcher out of a toast', () => {
  const store = { notifyErrorOnce: vi.fn() };
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const launcher = windowClientDbOptions(paths.launcher, () => store);

  expect(launcher.followerOnly).toBe(true);
  launcher.onLeaderTimeout(new Error('timed out'));
  expect(store.notifyErrorOnce).not.toHaveBeenCalled();
  expect(warn).toHaveBeenCalled();
  warn.mockRestore();
});

it('still tells the person in the main window', () => {
  const store = { notifyErrorOnce: vi.fn() };
  const main = windowClientDbOptions('/app/show', () => store);

  expect(main.followerOnly).toBe(false);
  main.onLeaderTimeout(new Error('timed out'));
  expect(store.notifyErrorOnce).toHaveBeenCalledWith(
    'db-leader-timeout',
    expect.any(Error),
  );
});
