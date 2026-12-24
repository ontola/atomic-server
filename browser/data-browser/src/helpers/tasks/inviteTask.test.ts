// @vitest-environment jsdom
import { Agent, generateInviteToken } from '@tomic/lib';
import { Resource, Store, taskSchema } from '@tomic/react';
import {
  isInviteExpired,
  parseTaskInvites,
  taskInvitesOf,
} from '@tomic/resource-ui/helpers/taskInvites';
import { describe, expect, it, vi } from 'vitest';
import {
  addTaskInvite,
  claimInvitedTask,
  claimTaskInvite,
  inviteId,
  removeTaskInvite,
  taskInviteFor,
} from './inviteTask';

const { assignees, invited } = taskSchema.properties;
const owner = 'atomic:agent:owner';
const marit = 'atomic:agent:marit';
const other = 'atomic:agent:other';
const target = 'https://example.com/task';

function taskWith(agents: string[] = []) {
  const store = new Store({ serverUrl: 'https://example.com', connect: false });
  const task = new Resource(target);
  task.setStore(store);
  if (agents.length) void task.set(assignees, agents, false);
  const save = vi.spyOn(task, 'save').mockResolvedValue('persisted');

  return { store, task, save };
}

async function makeToken(peer = false) {
  const keys = await Agent.generateKeyPair();
  const agent = await Agent.fromSecret(
    Agent.buildSecret(keys.privateKey, `did:ad:agent:${keys.publicKey}`),
  );

  return {
    signer: agent.subject!,
    token: await generateInviteToken(
      target,
      agent,
      true,
      undefined,
      undefined,
      peer,
      peer ? undefined : 1,
    ),
  };
}

describe('the invites of a task', () => {
  it('reads malformed values as empty', () => {
    for (const bad of [undefined, null, 'x', 5, {}, [null, 5, 'x', {}]])
      expect(parseTaskInvites(bad)).toEqual([]);
    expect(
      parseTaskInvites([
        { id: 'a', by: owner, at: 'yesterday' },
        { id: 'b', by: owner, at: 1, contact: 5, expires: 'x', replaces: '' },
      ]),
    ).toEqual([{ id: 'b', by: owner, at: 1 }]);
  });

  it('expires at its time, and never without one', () => {
    expect(isInviteExpired({ expires: 10 }, 9)).toBe(false);
    expect(isInviteExpired({ expires: 10 }, 10)).toBe(true);
    expect(isInviteExpired({}, 10)).toBe(false);
  });

  it('recognizes an invite without holding its address, link or token', async () => {
    const { token } = await makeToken();
    const link = `https://example.com/app/invite?token=${encodeURIComponent(token)}`;
    const entry = taskInviteFor(link, {
      by: owner,
      at: 5,
      contact: 'did:ad:contact',
      replaces: other,
    });

    expect(entry.id).toBe(inviteId(token));
    expect(entry.id).toMatch(/^[0-9a-f]{32}$/);
    expect(entry).toMatchObject({
      by: owner,
      at: 5,
      contact: 'did:ad:contact',
      replaces: other,
    });
    expect(entry.expires).toBeGreaterThan(Date.now());
    const signature = JSON.parse(atob(token))[
      'https://atomicdata.dev/properties/signature'
    ];
    const text = JSON.stringify(entry);
    expect(text).not.toContain(token);
    expect(text).not.toContain(signature);
  });

  it('adds and removes one, leaving the others', async () => {
    const { task, save } = taskWith();
    const a = { id: 'a', by: owner, at: 1 };
    const b = { id: 'b', by: other, at: 2 };
    await addTaskInvite(task, a);
    await addTaskInvite(task, b);
    expect(taskInvitesOf(task)).toEqual([a, b]);
    await removeTaskInvite(task, 'a');
    expect(taskInvitesOf(task)).toEqual([b]);
    save.mockClear();
    await removeTaskInvite(task, 'a');
    expect(save).not.toHaveBeenCalled();
    await removeTaskInvite(task, 'b');
    expect(task.get(invited)).toBeUndefined();
  });
});

describe('claiming an invite', () => {
  const invite = { id: 'a', by: owner, at: 1 };

  it('assigns, and drops the invite, in one save', async () => {
    const { task, save } = taskWith([owner]);
    await addTaskInvite(task, invite);
    await addTaskInvite(task, { ...invite, id: 'b' });
    save.mockClear();

    expect(await claimTaskInvite(task, 'a', marit)).toBe(true);
    expect(task.get(assignees)).toEqual([owner, marit]);
    expect(taskInvitesOf(task).map(i => i.id)).toEqual(['b']);
    expect(save).toHaveBeenCalledOnce();
    // Opening the link again changes nothing.
    expect(await claimTaskInvite(task, 'a', marit)).toBe(false);
    expect(save).toHaveBeenCalledOnce();
  });

  it('takes the place of whoever handed the task over', async () => {
    const { task } = taskWith(['did:ad:agent:owner', other]);
    await addTaskInvite(task, { ...invite, replaces: owner });
    await claimTaskInvite(task, 'a', marit);
    expect(task.get(assignees)).toEqual([other, marit]);
  });

  it('assigns nobody twice, in either spelling', async () => {
    const { task } = taskWith(['did:ad:agent:marit']);
    await addTaskInvite(task, invite);
    expect(await claimTaskInvite(task, 'a', marit)).toBe(true);
    expect(task.get(assignees)).toEqual(['did:ad:agent:marit']);
  });

  it('is not for the inviter, a stranger to the invite, or after it expired', async () => {
    const { task, save } = taskWith([other]);
    await addTaskInvite(task, invite);
    await addTaskInvite(task, { ...invite, id: 'old', expires: 5 });
    save.mockClear();
    expect(await claimTaskInvite(task, 'a', 'did:ad:agent:owner')).toBe(false);
    expect(await claimTaskInvite(task, 'unknown', marit)).toBe(false);
    expect(await claimTaskInvite(task, 'old', marit)).toBe(false);
    expect(task.get(assignees)).toEqual([other]);
    expect(save).not.toHaveBeenCalled();
  });
});

describe('claiming from the invite link', () => {
  const signedIn = (store: Store, subject: string) =>
    vi.spyOn(store, 'getAgent').mockReturnValue({ subject } as Agent);

  it('reads a task on a server fresh, and only claims with the right token', async () => {
    const { token, signer } = await makeToken();
    const { store, task } = taskWith();
    await addTaskInvite(task, { id: inviteId(token), by: signer, at: 1 });
    const fetch = vi
      .spyOn(store, 'fetchResourceFromServer')
      .mockResolvedValue(task);

    signedIn(store, signer);
    expect(
      await claimInvitedTask(store, token, { peer: false }),
    ).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();

    signedIn(store, marit);
    const stranger = (await makeToken()).token;
    expect(
      await claimInvitedTask(store, stranger, { peer: false }),
    ).toBeUndefined();
    expect(await claimInvitedTask(store, token, { peer: false })).toBe(target);
    expect(fetch).toHaveBeenCalledWith(target);
    expect(task.get(assignees)).toEqual([marit]);
  });

  it('finds the task of a shared drive on this device', async () => {
    const { token, signer } = await makeToken(true);
    const { store, task } = taskWith();
    await addTaskInvite(task, { id: inviteId(token), by: signer, at: 1 });
    signedIn(store, marit);
    const fetch = vi.spyOn(store, 'fetchResourceFromServer');
    const query = vi
      .spyOn(store, 'queryLocalDb')
      .mockResolvedValue({ subjects: [target], count: 1 } as never);
    vi.spyOn(store, 'getResource').mockResolvedValue(task);

    expect(await claimInvitedTask(store, token, { peer: true })).toBe(target);
    expect(query).toHaveBeenCalledWith({ drive: target, property: invited });
    expect(fetch).not.toHaveBeenCalled();
  });
});
