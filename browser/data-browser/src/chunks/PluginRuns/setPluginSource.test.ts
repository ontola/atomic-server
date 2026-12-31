// @wc-ignore-file
import { core, type Store } from '@tomic/react';
import { expect, it, vi } from 'vitest';
import { setPluginSource } from './runScript';

vi.mock('@tomic/lib/plugin-run.worker.js?worker', () => ({
  default: class {},
}));

vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  ensureSchema: async () => ({
    properties: { 'plugin-source': 'urn:source', entrypoint: 'urn:entrypoint' },
  }),
}));

it('says which code it saved when the script is what an app opens to', async () => {
  const values: Record<string, Record<string, unknown>> = {
    app: { 'urn:entrypoint': 'view' },
    view: { [core.properties.parent]: 'app', 'urn:source': 'old code' },
    helper: { [core.properties.parent]: 'app' },
  };
  const notifyAppCodeSaved = vi.fn(async () => undefined);
  const store = {
    notifyAppCodeSaved,
    getResource: async (subject: string) => ({
      subject,
      get: (property: string) => values[subject][property],
      set: async (property: string, value: unknown) => {
        values[subject][property] = value;
      },
      save: async () => undefined,
    }),
  } as unknown as Store;

  await setPluginSource(store, 'helper', 'drive', 'other code');
  expect(notifyAppCodeSaved).not.toHaveBeenCalled();

  await setPluginSource(store, 'view', 'drive', 'new code');
  expect(values.view['urn:source']).toBe('new code');
  expect(notifyAppCodeSaved.mock.calls).toEqual([
    ['app', 'new code', 'old code'],
  ]);

  // Two at once still follow each other.
  notifyAppCodeSaved.mockClear();
  await Promise.all(
    ['second', 'third'].map(code =>
      setPluginSource(store, 'view', 'drive', code),
    ),
  );
  expect(notifyAppCodeSaved.mock.calls).toEqual([
    ['app', 'second', 'new code'],
    ['app', 'third', 'second'],
  ]);
});
