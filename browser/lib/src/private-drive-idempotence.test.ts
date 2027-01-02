import { describe, it, vi } from 'vitest';
import { Agent } from './agent.js';
import { JSCryptoProvider } from './CryptoProvider.js';
import { core } from './ontologies/core.js';
import { server } from './ontologies/server.js';
import { Resource } from './resource.js';
import { testStore } from './test-store.js';

/**
 * The product minted a fresh "My drive" on each sign-in. Derivation itself is
 * stable (see `subtle-private-drive.test.ts`), so the churn has to come from
 * the path around it: a second call that does not recognise the drive the
 * first one made.
 */
describe('ensurePrivateDrive is idempotent', () => {
  it('returns the same subject after the in-memory cache is dropped', async ({
    expect,
  }) => {
    const { store } = await testStore();

    const first = await store.ensurePrivateDrive();

    // In-memory cache eviction only; browser E2E covers actual reloads.
    (
      store as unknown as { _resources: Map<string, unknown> }
    )._resources.clear();

    const second = await store.ensurePrivateDrive();

    expect(second.subject).toBe(first.subject);
  });

  it('does not accumulate drives on the list when called repeatedly', async ({
    expect,
  }) => {
    const { store } = await testStore();

    const first = await store.ensurePrivateDrive();
    await store.ensurePrivateDrive();
    const third = await store.ensurePrivateDrive();

    const listed = third.getSubjects(server.properties.drives);
    const own = listed.filter(s => s === first.subject);

    expect(own).toEqual([first.subject]);
  });

  it('migrates once per agent even when setAgent fires repeatedly', async ({
    expect,
  }) => {
    const { store, agentDID } = await testStore();
    const agent = store.getAgent()!;

    agent.legacySubject = 'https://atomicdata.dev/agents/QmExample=';

    let fetches = 0;
    const internals = store as unknown as {
      adoptLegacyAgentIdentity: (a: unknown) => Promise<void>;
      fetchLegacyAgentResource: (s: string) => Promise<undefined>;
    };

    internals.fetchLegacyAgentResource = async () => {
      fetches++;

      return undefined;
    };

    // Booting sets an agent more than once; each pass used to migrate again.
    await Promise.all([
      internals.adoptLegacyAgentIdentity(agent),
      internals.adoptLegacyAgentIdentity(agent),
    ]);
    await internals.adoptLegacyAgentIdentity(agent);

    expect(fetches).toBe(1);
    expect(agentDID).toBeTruthy();
  });

  it('waits for a server that is still starting', async ({ expect }) => {
    const { store } = await testStore();
    const agent = store.getAgent()!;
    agent.legacySubject = 'https://atomicdata.dev/agents/QmExample=';
    const fetchLegacy = vi.fn(async () => undefined);
    const internals = store as unknown as {
      adoptLegacyAgentIdentity: (a: unknown) => Promise<void>;
      fetchLegacyAgentResource: () => Promise<undefined>;
      webSockets: Map<string, unknown>;
    };
    internals.fetchLegacyAgentResource = fetchLegacy;
    internals.webSockets.set(store.getServerUrl(), {});
    store.setServerConnected(false);

    await internals.adoptLegacyAgentIdentity(agent);
    await internals.adoptLegacyAgentIdentity(agent);
    expect(fetchLegacy).not.toHaveBeenCalled();

    store.setServerConnected(true);
    await vi.waitFor(() => expect(fetchLegacy).toHaveBeenCalledTimes(1));
    store.setServerConnected(false);
    store.setServerConnected(true);
    await Promise.resolve();
    expect(fetchLegacy).toHaveBeenCalledTimes(1);
  });

  it('also looks for a legacy agent at its current atomic:agent subject', async ({
    expect,
  }) => {
    const { store } = await testStore();
    const asked: string[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const internals = store as unknown as {
      getResource: (s: string) => Promise<unknown>;
      fetchLegacyAgentResource: (s: string) => Promise<unknown>;
    };
    const found = { error: undefined };

    internals.getResource = async (subject: string) => {
      asked.push(subject);

      if (subject.startsWith('atomic:agent:')) return found;

      throw 'not found';
    };

    const result = await internals.fetchLegacyAgentResource(
      'https://atomicdata.dev/agents/QmExample=',
    );

    expect(result).toBe(found);
    expect(asked.at(-1)).toBe('atomic:agent:QmExample=');
    warn.mockRestore();
  });

  it('reads the old server before the atomic:agent the sign-in just made', async ({
    expect,
  }) => {
    // A desktop or atomic.place sign-in with an atomicdata.dev secret: this
    // server has no `/agents/{pubkey}`, and `atomic:agent:{pubkey}` is the
    // signed-in agent's own (empty) resource. That one must not stand in for
    // the old account, or the name and drives on atomicdata.dev never arrive.
    const { store } = await testStore();
    const { publicKey, privateKey } = await Agent.generateKeyPair();
    const agent = new Agent(
      new JSCryptoProvider(privateKey),
      `atomic:agent:${publicKey}`,
    );
    agent.legacySubject = `https://atomicdata.dev/agents/${publicKey}`;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const current = store.getResourceLoading(agent.subject!, {
      newResource: true,
    });
    await current.set(core.properties.isA, [core.classes.agent], false);
    const legacy = store.getResourceLoading(agent.legacySubject, {
      newResource: true,
    });
    await legacy.set(core.properties.name, 'joep.io', false);

    const getResource = store.getResource.bind(store);
    vi.spyOn(store, 'getResource').mockImplementation(async subject => {
      if (subject.startsWith('https://example.com/agents/')) {
        const missing = new Resource(subject);
        missing.error = new Error('Not found');

        return missing;
      }

      return getResource(subject);
    });

    const found = await (
      store as unknown as {
        fetchLegacyAgentResource: (s: string) => Promise<Resource>;
      }
    ).fetchLegacyAgentResource(agent.legacySubject);

    expect(found.subject).toBe(agent.legacySubject);
    expect(found.get(core.properties.name)).toBe('joep.io');
    warn.mockRestore();
  });

  it('logs why a migration failed, not an empty object', async ({ expect }) => {
    const { store } = await testStore();
    const agent = store.getAgent()!;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    agent.legacySubject = 'https://atomicdata.dev/agents/QmExample=';
    (
      store as unknown as { fetchLegacyAgentResource: () => Promise<never> }
    ).fetchLegacyAgentResource = () => Promise.reject({ reason: 'offline' });

    await (
      store as unknown as { adoptLegacyAgentIdentity: (a: unknown) => unknown }
    ).adoptLegacyAgentIdentity(agent);

    expect(warn).toHaveBeenCalledWith(
      '[atomic] Migrating the previous account failed: {"reason":"offline"}',
    );
    warn.mockRestore();
  });
});
