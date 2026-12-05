import { afterEach, describe, expect, it, vi } from 'vitest';
import '../../../../lib/src/test-setup';
import { testStore } from '../../../../lib/src/test-store';
import { Resource } from '../../../../lib/src/resource';
import { Agent } from '../../../../lib/src/agent';
import { JSCryptoProvider } from '../../../../lib/src/CryptoProvider';
import type { Store } from '../../../../lib/src/store';
import type { Commit } from '../../../../lib/src/commit';
import { conversations, core } from '@tomic/react';
import { ensureEncryptionKey } from './conversations';

vi.mock('loro-crdt', () => import('loro-crdt/nodejs'));
vi.mock('loro-crdt/web', () => import('loro-crdt/nodejs'));
// Only key derivation is stubbed: signing, Resource saves, durable queue
// bookkeeping, Loro replica imports and authoritative HTTP reads stay real.
vi.mock('./conversationCrypto', () => ({
  encryptionKeyFor: async (agent: { subject: string }) =>
    `key:${agent.subject}`,
  hybridKeyFor: async (agent: { subject: string }) => `hybrid:${agent.subject}`,
}));

const KEY = conversations.properties.encryptionKey;
const HYBRID = conversations.properties.hybridEncryptionKey;
const stores: Store[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) {
    store.setServerConnected(false);
    store.setCommitTransport(undefined);
  }

  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function setup() {
  const { store, agentDID, posted, postCommitSpy } = await testStore({
    connect: false,
  });
  stores.push(store);
  const snapshots = new Map<string, Uint8Array>();
  const queue = new Map<string, string>();
  type QueueWrite = {
    puts: { subject: string; value: string }[];
    deletes: string[];
  };

  const writeQueue = (write: QueueWrite) => {
    for (const row of write.puts) queue.set(row.subject, row.value);
    for (const subject of write.deletes) queue.delete(subject);
  };

  store.setClientDb({
    isOpen: true,
    isReady: true,
    supportsDurablePersistence: true,
    waitForInit: async () => true,
    waitForReady: async () => true,
    outboxEntries: async () => [...queue.values()],
    outboxWrite: async (write: QueueWrite) => writeQueue(write),
    putLoroSnapshot: async (
      subject: string,
      snapshot: Uint8Array,
      _last: unknown,
      write?: QueueWrite,
    ) => {
      snapshots.set(subject, snapshot);
      if (write) writeQueue(write);
    },
    getResourceWithSnapshot: async (subject: string) => ({
      jsonAd: null,
      snapshot: snapshots.get(subject),
    }),
  } as never);
  await store.outbox.whenHydrated();

  const profile = await store.newResource({
    subject: agentDID,
    noParent: true,
    isA: core.classes.agent,
    propVals: { [core.properties.name]: 'Owner' },
  });
  await profile.save();
  const remote = new Resource(profile.subject);
  remote.importLoroUpdate(posted[0].loroUpdate!);
  const ack = (commit: Commit) => ({
    ...commit,
    id: `https://example.com/commits/${commit.signature}`,
  });
  postCommitSpy.mockImplementation(async commit => {
    remote.importLoroUpdate(commit.loroUpdate!);

    return ack(commit);
  });

  const rawFetch = vi.fn<typeof fetch>(async input => {
    const url = new URL(String(input));
    expect(url.origin).toBe(store.getServerUrl());
    expect(url.pathname).toBe('/resource');

    // This replica only learns commits explicitly accepted by the transport,
    // never the optimistic Resource currently held in the local Store.
    return new Response(JSON.stringify(remote.toObject()), {
      status: 200,
      headers: { 'content-type': 'application/ad+json' },
    });
  });
  store.injectFetch(rawFetch);
  const agent = store.getAgent()!;
  const key = `key:${agent.subject}`;

  return {
    store,
    profile,
    remote,
    agent,
    key,
    rawFetch,
    postCommitSpy,
    ack,
    snapshots,
    queue,
  };
}

describe('encryption-key publication across the real save queue', () => {
  it('does not publish before an actual commit acknowledgement held beyond 3.5 seconds', async () => {
    const { store, profile, remote, agent, key, postCommitSpy, ack } =
      await setup();
    const sent = Promise.withResolvers<Commit>();
    const accept = Promise.withResolvers<void>();
    postCommitSpy.mockImplementationOnce(async commit => {
      sent.resolve(commit);
      await accept.promise;
      remote.importLoroUpdate(commit.loroUpdate!);

      return ack(commit);
    });
    let completed = false;
    const outcome = ensureEncryptionKey(store, agent).then(value => {
      completed = true;

      return value;
    });
    await sent.promise;

    try {
      vi.useFakeTimers();
      await vi.advanceTimersByTimeAsync(4000);
      expect(profile.get(KEY)).toBe(key);
      expect(remote.get(KEY)).toBeUndefined();
      expect(completed).toBe(false);
      accept.resolve();
      expect(await outcome).toBe(key);
      expect(remote.get(KEY)).toBe(key);
      expect(remote.get(HYBRID)).toBe(`hybrid:${agent.subject}`);
    } finally {
      accept.resolve();
      await outcome.catch(() => undefined);
    }
  });

  it('leaves a durable queued key to its existing drain and confirms it only from the raw replica', async () => {
    const fixture = await setup();
    const { store, profile, remote, agent, key, postCommitSpy, ack, rawFetch } =
      fixture;
    store.setServerConnected(false);
    await expect(ensureEncryptionKey(store, agent)).rejects.toMatchObject({
      name: 'SaveQueuedError',
    });
    expect(fixture.snapshots.has(profile.subject)).toBe(true);
    expect(store.outbox.hasPending(profile.subject)).toBe(true);
    expect(fixture.queue.size).toBeGreaterThan(0);
    const save = vi.spyOn(profile, 'saveWithReceipt');
    const sent = Promise.withResolvers<Commit>();
    const accept = Promise.withResolvers<void>();
    postCommitSpy.mockImplementationOnce(async commit => {
      sent.resolve(commit);
      await accept.promise;
      remote.importLoroUpdate(commit.loroUpdate!);

      return ack(commit);
    });
    store.setServerConnected(true);
    const draining = store.syncDirtyResources();
    await sent.promise;
    let publishedWhileQueued = false;
    const during = ensureEncryptionKey(store, agent)
      .then(value => {
        publishedWhileQueued = true;

        return value;
      })
      .catch(error => error);

    try {
      vi.useFakeTimers();
      await vi.advanceTimersByTimeAsync(4000);
      expect(remote.get(KEY)).toBeUndefined();
      expect(profile.get(KEY)).toBe(key);
      expect(publishedWhileQueued).toBe(false);
      expect(save).not.toHaveBeenCalled();
      accept.resolve();
      await draining;
      await during;
      expect(store.outbox.hasPending(profile.subject)).toBe(false);
      expect(await ensureEncryptionKey(store, agent)).toBe(key);
      expect(rawFetch).toHaveBeenCalled();
      expect(remote.get(KEY)).toBe(key);
    } finally {
      accept.resolve();
      await draining;
      await during;
    }
  });

  it('confirms an already accepted key after a real persisted/none receipt instead of rejecting an empty drain', async () => {
    const { store, profile, remote, agent, key, rawFetch } = await setup();
    await ensureEncryptionKey(store, agent);
    expect(remote.get(KEY)).toBe(key);
    // A late dirty notification after another drain accepted these exact ops:
    // the coarse local flag is dirty, but signing finds no new Loro delta.
    profile.markDirty();
    const save = vi.spyOn(profile, 'saveWithReceipt');

    await expect(ensureEncryptionKey(store, agent)).resolves.toBe(key);
    expect(save).toHaveBeenCalledOnce();
    expect(await save.mock.results[0].value).toEqual({
      status: 'persisted',
      boundary: 'none',
    });
    expect(rawFetch).toHaveBeenCalled();
  });

  it.each([undefined, 'different-published-key'])(
    'does not mistake a clean optimistic key for raw server key %s',
    async serverKey => {
      const { store, profile, remote, agent, key, rawFetch } = await setup();
      profile.applyHydratedValues([
        [KEY, key],
        [HYBRID, `hybrid:${agent.subject}`],
      ]);
      if (serverKey) remote.applyHydratedValues([[KEY, serverKey]]);
      expect(profile.get(KEY)).toBe(key);
      expect(profile.hasUnsavedChanges()).toBe(false);
      expect(store.outbox.hasPending(profile.subject)).toBe(false);
      expect(remote.get(KEY)).toBe(serverKey);

      await expect(ensureEncryptionKey(store, agent)).rejects.toMatchObject({
        name: 'SaveQueuedError',
      });
      expect(rawFetch).toHaveBeenCalledOnce();
      expect(profile.get(KEY)).toBe(key);
      expect(remote.get(KEY)).toBe(serverKey);
    },
  );

  it('cancels a queued old identity while its exact raw server proof is still in flight', async () => {
    const { store, profile, remote, agent, rawFetch, postCommitSpy, ack } =
      await setup();
    store.setServerConnected(false);
    await expect(ensureEncryptionKey(store, agent)).rejects.toMatchObject({
      name: 'SaveQueuedError',
    });
    // Another delivery accepted the same key, but this tab still has its own
    // pending checkpoint and must guard the identity across its proof read.
    remote.importLoroUpdate(profile.getLoroDoc()!.export({ mode: 'snapshot' }));
    const sent = Promise.withResolvers<void>();
    const accept = Promise.withResolvers<void>();
    postCommitSpy.mockImplementationOnce(async commit => {
      sent.resolve();
      await accept.promise;

      return ack(commit);
    });
    store.setServerConnected(true);
    const draining = store.syncDirtyResources().catch(error => error);
    await sent.promise;
    expect(store.outbox.hasPending(profile.subject)).toBe(true);
    const response = Promise.withResolvers<Response>();
    rawFetch.mockImplementationOnce(() => response.promise);
    const outcome = ensureEncryptionKey(store, agent).catch(error => error);

    try {
      await vi.waitFor(() => expect(rawFetch).toHaveBeenCalledOnce());
      const keys = await Agent.generateKeyPair();
      const replacement = new Agent(
        new JSCryptoProvider(keys.privateKey),
        `did:ad:agent:${keys.publicKey}`,
      );
      store.setAgent(replacement);
      response.resolve(
        new Response(JSON.stringify(remote.toObject()), {
          headers: { 'content-type': 'application/ad+json' },
        }),
      );
      expect(await outcome).toMatchObject({ name: 'RequestCancelledError' });
      expect(store.getAgent()?.subject).toBe(replacement.subject);
      expect(
        postCommitSpy.mock.calls.every(
          ([commit]) => commit.signer === agent.subject,
        ),
      ).toBe(true);
    } finally {
      response.resolve(new Response('{}'));
      accept.resolve();
      await draining;
      await outcome;
    }
  });

  it.each(['host', 'local-only'])(
    'does not promote a %s acceptance or its later clean local value into server publication',
    async boundary => {
      const {
        store,
        profile,
        remote,
        agent,
        key,
        postCommitSpy,
        ack,
        rawFetch,
      } = await setup();
      const postsBefore = postCommitSpy.mock.calls.length;
      store.setServerConnected(false);

      if (boundary === 'host') {
        store.setCommitTransport(async commit => ack(commit));
      } else {
        store.registerLocalOnlyDrive(profile.subject);
      }

      await expect(ensureEncryptionKey(store, agent)).rejects.toMatchObject({
        name: 'SaveQueuedError',
      });
      expect(profile.get(KEY)).toBe(key);
      expect(remote.get(KEY)).toBeUndefined();
      expect(postCommitSpy).toHaveBeenCalledTimes(postsBefore);
      await expect(ensureEncryptionKey(store, agent)).rejects.toMatchObject({
        name: 'SaveQueuedError',
      });
      expect(rawFetch).not.toHaveBeenCalled();
    },
  );
});
