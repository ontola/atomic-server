import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../../../../lib/src/test-setup';
import { testStore } from '../../../../lib/src/test-store';
import { Resource as SourceResource } from '../../../../lib/src/resource';
import { RequestCancelledError as SourceCancelledError } from '../../../../lib/src/error';
import {
  conversations,
  core,
  RequestCancelledError,
  type Commit,
} from '@tomic/react';
import { addEpoch } from './conversationCrypto';
import {
  AgentLookupError,
  ensureEncryptionKey,
  hasMember,
  hasMembers,
  NoEncryptionKeyError,
  startConversation,
} from './conversations';

vi.mock('loro-crdt', () => import('loro-crdt/nodejs'));
vi.mock('loro-crdt/web', () => import('loro-crdt/nodejs'));

// The cryptography is wasm; what matters here is who ends up a member.
vi.mock('./conversationCrypto', () => ({
  encryptionKeyFor: vi.fn(async () => 'my-key'),
  hybridKeyFor: vi.fn(async () => 'my-hybrid-key'),
  addEpoch: vi.fn(async (members: { agent: string }[]) =>
    JSON.stringify(members.map(member => member.agent)),
  ),
  sealPayload: vi.fn(),
}));

const ME = 'did:ad:agent:me';
const OTHER = 'did:ad:agent:other';
const GENESIS = 'did:ad:conversation';

/** What the signed-in agent has published, as the mocked keys derive it. */
const PUBLISHED: Record<string, string> = {
  [conversations.properties.encryptionKey]: 'my-key',
  [conversations.properties.hybridEncryptionKey]: 'my-hybrid-key',
};
const published = (property: string) => PUBLISHED[property];

/** What the other person has published on the server. */
const THEIRS: Record<string, string> = {
  [conversations.properties.encryptionKey]: 'their-key',
  [conversations.properties.hybridEncryptionKey]: 'their-hybrid-key',
};

/**
 * A store that models the one rule these tests are about: a save of a resource
 * in an unhosted drive stays on this device, any other save is queued for the
 * server. `events` records the order of registration and saves.
 */
function setup() {
  const unhosted = new Set<string>();
  const outbox: string[] = [];
  const events: string[] = [];
  const props = new Map<string, unknown>();

  const conversation = {
    subject: GENESIS,
    get: (property: string) => props.get(property),
    remove: (property: string) => props.delete(property),
    save: vi.fn(async () => {
      events.push('save');

      if (!unhosted.has(GENESIS)) outbox.push(GENESIS);
    }),
  };

  const store = {
    getAgent: () => ({ subject: ME }),
    getServerUrl: () => 'https://example.com',
    serverConnected: true,
    readServerSnapshot: vi.fn(
      async (subject: string): Promise<Record<string, string>> =>
        subject === OTHER ? THEIRS : PUBLISHED,
    ),
    outbox: { hasPending: () => false },
    registerUnhostedDrive: vi.fn((drive: string) => {
      events.push('register');
      unhosted.add(drive);
    }),
    isUnhostedDrive: (drive: string) => unhosted.has(drive),
    getResource: vi.fn(async () => ({
      error: undefined,
      get: published,
      hasUnsavedChanges: () => false,
      set: vi.fn(),
      save: vi.fn(),
    })),
    // Recipients are read with readServerSnapshot; an ordinary refresh may
    // answer from the cache while offline.
    fetchResourceFromServer: vi.fn(),
    newResource: vi.fn(async ({ propVals }: { propVals: object }) => {
      for (const [property, value] of Object.entries(propVals)) {
        props.set(property, value);
      }

      props.set(core.properties.write, [ME]);

      return conversation;
    }),
  };

  return { store, conversation, outbox, events, unhosted };
}

describe('startConversation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('a note to yourself', () => {
    it('has only you as a member', async () => {
      const { store, conversation } = setup();

      await startConversation(store as never, []);

      expect(hasMembers(conversation as never, [ME])).toBe(true);
      expect(conversation.get(core.properties.read)).toEqual([ME]);
      expect(conversation.get(conversations.properties.conversationKeys)).toBe(
        JSON.stringify([ME]),
      );
    });

    it('is browser-only before the first save, so no commit is queued', async () => {
      const { store, outbox, events, unhosted } = setup();

      await startConversation(store as never, []);

      expect(store.registerUnhostedDrive).toHaveBeenCalledExactlyOnceWith(
        GENESIS,
      );
      expect(unhosted.has(GENESIS)).toBe(true);
      expect(events).toEqual(['register', 'save', 'save']);
      expect(outbox).toEqual([]);
    });

    it('can derive a first-use offline note key without fetching or publishing a public profile', async () => {
      const { store, conversation, outbox } = setup();
      store.getResource.mockRejectedValue(
        new Error('offline profile unavailable'),
      );
      await expect(startConversation(store as never, [])).resolves.toBe(
        conversation,
      );
      expect(store.getResource).not.toHaveBeenCalled();
      expect(outbox).toEqual([]);
    });

    it('never asks a server for anyone, and gives up its drive-wide write', async () => {
      const { store, conversation } = setup();

      await startConversation(store as never, []);

      expect(store.fetchResourceFromServer).not.toHaveBeenCalled();
      expect(store.readServerSnapshot).not.toHaveBeenCalled();
      expect(conversation.get(core.properties.write)).toBeUndefined();
    });
  });

  describe('looking up the other person', () => {
    it('says they have no key when the server confirms the profile without one', async () => {
      const { store } = setup();
      store.readServerSnapshot.mockResolvedValueOnce({});

      await expect(
        startConversation(store as never, [OTHER]),
      ).rejects.toBeInstanceOf(NoEncryptionKeyError);
    });

    it('names who could not be looked up when the connection is offline', async () => {
      const { store } = setup();
      store.readServerSnapshot.mockRejectedValue(
        new TypeError('Failed to fetch'),
      );

      const error = await startConversation(store as never, [OTHER]).catch(
        (e: unknown) => e,
      );

      expect(error).toBeInstanceOf(AgentLookupError);
      expect((error as AgentLookupError).agent).toBe(OTHER);
      // Recipients are looked up first, before our own key is confirmed.
      expect(store.readServerSnapshot).toHaveBeenCalledExactlyOnceWith(OTHER);
      expect(store.newResource).not.toHaveBeenCalled();
    });

    it('does not present a cached keyless profile as a successful offline lookup', async () => {
      const { store } = setup();
      store.fetchResourceFromServer.mockResolvedValue({
        subject: OTHER,
        get: () => undefined,
      });
      store.readServerSnapshot.mockRejectedValue(new Error('offline'));

      await expect(
        startConversation(store as never, [OTHER]),
      ).rejects.toBeInstanceOf(AgentLookupError);
      expect(store.fetchResourceFromServer).not.toHaveBeenCalled();
    });

    it('reports an unauthorized profile read as a failed lookup', async () => {
      const { store } = setup();
      store.readServerSnapshot.mockRejectedValue(new Error('Unauthorized'));

      await expect(
        startConversation(store as never, [OTHER]),
      ).rejects.toBeInstanceOf(AgentLookupError);
    });
  });

  describe('a conversation with someone else', () => {
    it('is unchanged: two members, hosted, queued for the server', async () => {
      const { store, conversation, outbox, unhosted } = setup();

      await startConversation(store as never, [OTHER]);

      expect(hasMembers(conversation as never, [ME, OTHER])).toBe(true);
      expect(store.readServerSnapshot).toHaveBeenCalledWith(OTHER);
      expect(store.fetchResourceFromServer).not.toHaveBeenCalled();
      expect(store.registerUnhostedDrive).not.toHaveBeenCalled();
      expect(unhosted.size).toBe(0);
      expect(outbox).toEqual([GENESIS, GENESIS]);
      expect(conversation.get(core.properties.write)).toBeUndefined();
    });

    it('seals to both hybrid keys when each member has published one', async () => {
      const { store } = setup();

      await startConversation(store as never, [OTHER]);

      expect(addEpoch).toHaveBeenCalledExactlyOnceWith([
        {
          agent: ME,
          encryptionKey: 'my-key',
          hybridKey: 'my-hybrid-key',
        },
        {
          agent: OTHER,
          encryptionKey: 'their-key',
          hybridKey: 'their-hybrid-key',
        },
      ]);
    });

    it('sends no hybrid key for someone who has not published one', async () => {
      const { store } = setup();
      store.readServerSnapshot.mockImplementation(async (subject: string) =>
        subject === OTHER
          ? { [conversations.properties.encryptionKey]: 'their-key' }
          : PUBLISHED,
      );

      await startConversation(store as never, [OTHER]);

      expect(vi.mocked(addEpoch).mock.calls[0][0][1]).toEqual({
        agent: OTHER,
        encryptionKey: 'their-key',
      });
    });

    it('does not count you twice', async () => {
      const { store, conversation } = setup();

      await startConversation(store as never, [OTHER, ME]);

      expect(conversation.get(core.properties.read)).toEqual([ME, OTHER]);
    });
  });

  it('refuses a non-empty list that is only yourself', async () => {
    const { store, outbox } = setup();

    await expect(startConversation(store as never, [ME])).rejects.toThrow(
      'Pick someone to message.',
    );
    expect(store.newResource).not.toHaveBeenCalled();
    expect(store.registerUnhostedDrive).not.toHaveBeenCalled();
    expect(outbox).toEqual([]);
  });
});

describe('hasMember', () => {
  const conversation = (read: unknown) =>
    ({ get: () => read }) as unknown as Parameters<typeof hasMember>[0];

  it('finds an agent among the readers', () => {
    expect(hasMember(conversation([ME, OTHER]), OTHER)).toBe(true);
  });

  it('is false for someone else, and for a conversation that is not loaded', () => {
    expect(hasMember(conversation([ME]), OTHER)).toBe(false);
    expect(hasMember(conversation(undefined), OTHER)).toBe(false);
  });
});

describe('hasMembers', () => {
  const resource = (read: string[]) =>
    ({
      get: (prop: string) => (prop === core.properties.read ? read : undefined),
    }) as never;

  it('matches the same agents in either spelling', () => {
    expect(
      hasMembers(resource(['atomic:agent:me', 'atomic:agent:other']), [
        'did:ad:agent:other',
        'did:ad:agent:me',
      ]),
    ).toBe(true);
  });

  it('does not match other members or another size', () => {
    expect(hasMembers(resource([ME, OTHER]), [ME, 'did:ad:agent:x'])).toBe(
      false,
    );
    expect(hasMembers(resource([ME, OTHER]), [ME])).toBe(false);
  });
});

describe('ensureEncryptionKey publication', () => {
  it('retries an already-derived but dirty local key and waits for server acceptance', async () => {
    const accepted = Promise.withResolvers<{
      status: 'persisted';
      boundary: 'server-accepted';
    }>();
    const resource = {
      get: published,
      hasUnsavedChanges: () => true,
      saveWithReceipt: vi.fn(() => accepted.promise),
    };
    const store = {
      getAgent: () => ({ subject: ME }),
      getServerUrl: () => 'https://example.com',
      serverConnected: true,
      readServerSnapshot: async () => PUBLISHED,
      getResource: async () => resource,
      outbox: { hasPending: () => false },
    };
    const resolved = vi.fn();
    const publish = ensureEncryptionKey(
      store as never,
      { subject: ME } as never,
    ).then(resolved);
    await vi.waitFor(() =>
      expect(resource.saveWithReceipt).toHaveBeenCalledOnce(),
    );
    expect(resolved).not.toHaveBeenCalled();
    accepted.resolve({ status: 'persisted', boundary: 'server-accepted' });
    await publish;
    expect(resolved).toHaveBeenCalledWith('my-key');
  });

  it('replays a cancelled key through the real Store/Resource queue before the remote replica accepts it', async () => {
    const { store, agentDID, posted, postCommitSpy } = await testStore();
    const snapshots = new Map<string, Uint8Array>();
    const queue = new Map<string, string>();

    const applyQueue = (write: {
      puts: { subject: string; value: string }[];
      deletes: string[];
    }) => {
      write.puts.forEach(row => queue.set(row.subject, row.value));
      write.deletes.forEach(subject => queue.delete(subject));
    };

    store.setClientDb({
      isOpen: true,
      isReady: true,
      supportsDurablePersistence: true,
      waitForInit: async () => true,
      waitForReady: async () => true,
      outboxEntries: async () => [...queue.values()],
      outboxWrite: async (write: Parameters<typeof applyQueue>[0]) =>
        applyQueue(write),
      putLoroSnapshot: async (
        subject: string,
        snapshot: Uint8Array,
        _last: unknown,
        write?: Parameters<typeof applyQueue>[0],
      ) => {
        snapshots.set(subject, snapshot);
        if (write) applyQueue(write);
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
    const remote = new SourceResource(profile.subject);
    remote.importLoroUpdate(posted[0].loroUpdate!);
    store.injectFetch(
      async () =>
        new Response(
          JSON.stringify({ '@id': remote.subject, ...remote.getPropVals() }),
          { headers: { 'content-type': 'application/ad+json' } },
        ),
    );
    const sent = Promise.withResolvers<Commit>();
    const accept = Promise.withResolvers<Commit>();
    postCommitSpy
      .mockRejectedValueOnce(
        new SourceCancelledError('Save queue changed during delivery'),
      )
      .mockImplementationOnce(async commit => {
        sent.resolve(commit);

        return accept.promise;
      });
    await expect(
      ensureEncryptionKey(store, store.getAgent()!),
    ).rejects.toBeInstanceOf(SourceCancelledError);
    expect(profile.get(conversations.properties.encryptionKey)).toBe('my-key');
    expect(profile.get(conversations.properties.hybridEncryptionKey)).toBe(
      'my-hybrid-key',
    );
    expect(store.outbox.hasPending(profile.subject)).toBe(true);
    expect(remote.get(conversations.properties.encryptionKey)).toBeUndefined();
    // The publisher's retry starts on the next timer turn, after the failed
    // drain's bookkeeping has settled.
    await new Promise(resolve => setTimeout(resolve, 0));
    await expect(
      ensureEncryptionKey(store, store.getAgent()!),
    ).rejects.toMatchObject({ name: 'SaveQueuedError' });
    const commit = await sent.promise;
    expect(commit.signer).toBe(store.getAgent()?.subject);
    remote.importLoroUpdate(commit.loroUpdate!);
    expect(remote.get(conversations.properties.encryptionKey)).toBe('my-key');
    expect(remote.get(conversations.properties.hybridEncryptionKey)).toBe(
      'my-hybrid-key',
    );
    accept.resolve({
      ...commit,
      id: `https://example.com/commits/${commit.signature}`,
    });
    await store.syncDirtyResources();
    await expect(ensureEncryptionKey(store, store.getAgent()!)).resolves.toBe(
      'my-key',
    );
    expect(store.outbox.hasPending(profile.subject)).toBe(false);
    store.setServerConnected(false);
  });

  it('does not publish an old identity after an asynchronous resource lookup', async () => {
    let subject = ME;
    const loaded = Promise.withResolvers<never>();
    const resource = {
      get: () => undefined,
      set: vi.fn(),
      save: vi.fn(),
      saveWithReceipt: vi.fn(),
    };
    const store = {
      getAgent: () => ({ subject }),
      getServerUrl: () => 'https://example.com',
      getResource: () => loaded.promise,
    };
    const outcome = ensureEncryptionKey(
      store as never,
      { subject: ME } as never,
    ).catch(error => error);
    await Promise.resolve();
    subject = OTHER;
    loaded.resolve(resource as never);
    expect(await outcome).toBeInstanceOf(RequestCancelledError);
    expect(resource.set).not.toHaveBeenCalled();
    expect(resource.saveWithReceipt).not.toHaveBeenCalled();
  });

  it('does not claim remote publication for an offline checkpoint', async () => {
    const resource = {
      get: published,
      hasUnsavedChanges: () => true,
      saveWithReceipt: vi.fn(async () => ({
        status: 'offline',
        boundary: 'local-checkpoint',
      })),
    };
    const store = {
      getAgent: () => ({ subject: ME }),
      getServerUrl: () => 'https://example.com',
      serverConnected: false,
      readServerSnapshot: async () => PUBLISHED,
      getResource: async () => resource,
      outbox: { hasPending: () => true },
    };
    await expect(
      ensureEncryptionKey(store as never, { subject: ME } as never),
    ).rejects.toThrow(/not.*acknowledged|queued/i);
  });
});
