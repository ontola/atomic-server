import { afterEach, describe, expect, it, vi } from 'vitest';
import { Resource } from './resource.js';
import { Store } from './store.js';
import { LocalOutbox } from './local-outbox.js';
import { core } from './ontologies/core.js';
import { LoroLoader } from './loro-loader.js';
import {
  getLoroPoisoning,
  isLoroPoisoned,
  LoroUnavailableError,
  markLoroPoisoned,
  resetLoroPoisoningForTests,
} from './loro-health.js';

/**
 * A trap in the page's loro-wasm instance (Sentry ATOMIC-BROWSER-4H, 6R and
 * friends) leaves every later Loro call trapping too. The first trap must be
 * noticed, and the work that would only trap again must stop, so the app can
 * ask for a reload instead of failing every edit and every incoming update.
 */
const NAME = core.properties.name;
const SUBJECT = 'https://example.com/poisoned';

function snapshotNamed(name: string): Uint8Array {
  const doc = new LoroLoader.Loro.LoroDoc();
  doc.getMap('properties').set(NAME, name);
  doc.commit();

  return doc.export({ mode: 'snapshot' });
}

describe('a trapped Loro instance', () => {
  afterEach(() => {
    resetLoroPoisoningForTests();
    vi.restoreAllMocks();
  });

  it('is noticed when an incoming merge traps, and later Loro calls are skipped', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const resource = new Resource(SUBJECT);
    resource.importLoroUpdate(snapshotNamed('First'), true);
    expect(resource.get(NAME)).toBe('First');

    const trap = new WebAssembly.RuntimeError('unreachable executed');
    const doc = resource.getLoroDoc()!;
    const importSpy = vi.spyOn(doc, 'import').mockImplementation(() => {
      throw trap;
    });

    // The incoming WS update path: `applyIncoming` -> `importLoroUpdate`.
    expect(resource.importLoroUpdate(snapshotNamed('Second')).complete).toBe(
      false,
    );
    expect(isLoroPoisoned()).toBe(true);
    expect(getLoroPoisoning()).toMatchObject({ error: trap, op: 'import' });

    // A later merge does not call into the trapped instance again.
    importSpy.mockClear();
    resource.importLoroUpdate(snapshotNamed('Third'));
    expect(importSpy).not.toHaveBeenCalled();

    // Nor does creating a document for another resource.
    const other = new Resource(`${SUBJECT}/other`);
    expect(() => other.getLoroDoc()).toThrow(LoroUnavailableError);
  });

  it('is noticed when merging a resource traps on export, and the store stops applying', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const incoming = new Resource(SUBJECT);
    incoming.importLoroUpdate(snapshotNamed('From the server'), true);
    incoming.get(NAME);

    // ATOMIC-BROWSER-61: `addResource` -> `Resource.merge` ->
    // `extractLoroSnapshot` -> `export({ mode: 'snapshot' })` trapped.
    const trap = new WebAssembly.RuntimeError('unreachable executed');
    vi.spyOn(incoming.getLoroDoc()!, 'export').mockImplementation(() => {
      throw trap;
    });
    const open = new Resource(SUBJECT);
    expect(() => open.merge(incoming)).toThrow(trap);
    expect(getLoroPoisoning()).toMatchObject({ error: trap, op: 'export' });

    const store = new Store({ serverUrl: 'https://example.com' });
    expect(
      store.applyIncoming({
        subject: SUBJECT,
        resource: incoming,
        source: 'ws-sub-push',
      }),
    ).toBe('deduped');
  });

  it('keeps queued writes queued, without counting failures', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const outbox = new LocalOutbox();
    outbox.markDirty(SUBJECT);

    // Poison through a real guarded call.
    const victim = new Resource(`${SUBJECT}/victim`);
    victim.importLoroUpdate(snapshotNamed('x'), true);
    vi.spyOn(victim.getLoroDoc()!, 'import').mockImplementation(() => {
      throw new WebAssembly.RuntimeError('unreachable executed');
    });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    victim.importLoroUpdate(snapshotNamed('y'));
    expect(isLoroPoisoned()).toBe(true);

    const drainSubject = vi.fn(async () => undefined);
    await outbox.drain({ sort: entries => [...entries], drainSubject });

    expect(drainSubject).not.toHaveBeenCalled();
    expect(outbox.getEntry(SUBJECT)).toBeDefined();
    expect(outbox.getEntry(SUBJECT)?.failures ?? 0).toBe(0);
  });

  it('does not re-arm the outbox drain while Loro is poisoned', async () => {
    vi.useFakeTimers();

    try {
      const store = new Store({ serverUrl: 'https://example.com' });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const s = store as any;
      vi.spyOn(s, 'getAgent').mockReturnValue({ subject: 'did:ad:agent:x' });
      store.outbox.markDirty(SUBJECT);
      // Clear the timer that markDirty armed before Loro broke.
      vi.clearAllTimers();
      markLoroPoisoned(new WebAssembly.RuntimeError('unreachable executed'));

      const drain = vi.spyOn(store.outbox, 'drain');
      s.scheduleOutboxDrain();
      await store.syncDirtyResources();

      expect(vi.getTimerCount()).toBe(0);
      expect(drain).not.toHaveBeenCalled();
      expect(store.outbox.getEntry(SUBJECT)).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
