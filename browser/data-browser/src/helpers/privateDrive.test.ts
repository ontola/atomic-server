import { expect, it, vi } from 'vitest';
import { server, type Store } from '@tomic/lib';
import { ownedWorkspaceDrive } from './privateDrive';

const drive = 'atomic:welcome';
const agent = 'did:ad:agent:owner';
const resource = (creator: string) => ({
  hasClasses: (classSubject: string) => classSubject === server.classes.drive,
  getCreatedBy: () => creator,
});

it.each([
  ['atomic:agent:owner', drive],
  ['atomic:agent:other', undefined],
] as const)(
  'checks the creator again after the account vault restores a missing drive',
  async (creator, expected) => {
    const recover = vi.fn(async () => undefined);
    const getResource = vi
      .fn()
      .mockResolvedValueOnce({ error: Error('missing') })
      .mockResolvedValue(resource(creator));
    const store = { getResource } as unknown as Store;
    expect(await ownedWorkspaceDrive(store, agent, drive, recover)).toBe(
      expected,
    );
    expect(recover).toHaveBeenCalledOnce();
  },
);

it('does not request a backup for a known shared drive or a server URL', async () => {
  const recover = vi.fn();
  const getResource = vi.fn().mockResolvedValue(resource('atomic:agent:other'));
  const store = { getResource } as unknown as Store;
  expect(
    await ownedWorkspaceDrive(store, agent, drive, recover),
  ).toBeUndefined();
  expect(
    await ownedWorkspaceDrive(store, agent, 'https://other.example', recover),
  ).toBeUndefined();
  expect(recover).not.toHaveBeenCalled();
  expect(getResource).toHaveBeenCalledTimes(1);
});
