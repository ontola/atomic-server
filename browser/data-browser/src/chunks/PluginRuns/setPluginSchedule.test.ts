import { expect, it, vi } from 'vitest';
import type { Store } from '@tomic/react';
import { fetchPlugin } from './pluginRequest';
import { setPluginSchedule } from './runScript';

// What a plugin contacts is tested in `pluginContacts.test.tsx`.
vi.mock('./pluginContacts', () => ({
  declaredOrigins: () => [],
  requireContacts: async () => [],
}));
vi.mock('@tomic/react', async original => ({
  ...(await original<typeof import('@tomic/react')>()),
  findSchema: async () => ({}),
  signRequest: async () => ({}),
}));
vi.mock('./pluginRequest', () => ({
  fetchPlugin: vi.fn(),
  pluginUrl: (url: string) => url,
}));

const store = {
  getServerUrl: () => 'https://node.test',
  getAgent: () => ({}),
} as unknown as Store;

it('approves code only when it is told which', async () => {
  vi.mocked(fetchPlugin).mockImplementation(async () => new Response());
  const target = { drive: 'drive', plugin: 'plugin' };
  // The way the assistant calls it.
  await setPluginSchedule(store, target, 900);
  await setPluginSchedule(store, target, 900, 'shown');
  const bodies = vi
    .mocked(fetchPlugin)
    .mock.calls.map(([, , init]) =>
      JSON.parse((init as { body: string }).body),
    );
  expect(bodies).toEqual([
    { ...target, intervalSeconds: 900, contacts: [] },
    {
      ...target,
      intervalSeconds: 900,
      approveCode: 'shown',
      contacts: [],
    },
  ]);
});
