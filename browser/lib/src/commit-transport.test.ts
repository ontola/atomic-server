import { afterEach, describe, expect, it, vi } from 'vitest';
import { Agent } from './agent.js';
import { decodeB64, encodeB64 } from './base64.js';
import { bytesToHex } from './value.js';
import {
  NativeClientDb,
  NativeCryptoProvider,
  type NativeChannel,
} from './client-db.native.js';
import { commits } from './ontologies/commits.js';
import { core } from './ontologies/core.js';
import { server } from './ontologies/server.js';
import { JSCryptoProvider } from './CryptoProvider.js';
import { Store, StoreEvents } from './store.js';
import { isReadOnlyRefusal } from './error.js';

/** `READ_ONLY` in `lib/src/runtime/node.rs`. */
const READ_ONLY = 'You can only read this, so nothing was changed.';

/**
 * The Flutter app's embedded renderer: a `connect: false` store whose host
 * (Rust) holds the real store and the agent's key. Before the commit
 * transport, a page like that never saved an edit anywhere the host kept:
 * typed text was gone once the page closed.
 */
async function embeddedStore({ transport = true, noServer = false } = {}) {
  const keys = await Agent.generateKeyPair();
  const agentDID = `did:ad:agent:${keys.publicKey}`;
  const key = new JSCryptoProvider(keys.privateKey);
  const calls: Array<[string, unknown[]]> = [];
  /** Commits the host applied, as it received them. */
  const applied: Array<Record<string, unknown>> = [];
  /** What the host has, as it answers a read; `readOnly` makes it refuse. */
  const host = {
    readOnly: false,
    rows: new Map<string, { jsonAd: string; snapshot: string }>(),
  };

  // The host's side of the channel: signs, applies, keeps no page database.
  const channel: NativeChannel = {
    async call(method, args) {
      calls.push([method, args]);

      switch (method) {
        case 'init':
          return true;
        case 'publicKey':
          return keys.publicKey;
        case 'sign':
          return key.sign(args[0] as string);
        case 'signBytes':
          return key.signBytes(decodeB64(args[0] as string));
        case 'applyCommit':
          if (host.readOnly) throw new Error(READ_ONLY);
          applied.push(JSON.parse(args[0] as string));

          return null;
        case 'getResourcesWithSnapshots':
          return (args[0] as string[]).map(
            s => host.rows.get(s) ?? { jsonAd: null, snapshot: null },
          );
        case 'outboxEntries':
        case 'query':
          return method === 'query' ? { subjects: [], count: 0 } : [];
        default:
          return null;
      }
    },
  };
  const db = new NativeClientDb(channel);
  const store = new Store({
    serverUrl: 'https://embed.invalid',
    connect: false,
    noServer,
    agent: new Agent(new NativeCryptoProvider(channel), agentDID),
    commitTransport: transport ? db.commitTransport : undefined,
  });
  store.setClientDb(db);
  await db.waitForInit();

  vi.spyOn(store, 'getProperty').mockRejectedValue(
    new Error('test: property validation skipped'),
  );
  const fetch = vi.fn(async () => {
    throw new Error('test: no network in the embed');
  });
  store.injectFetch(fetch);
  const postCommit = vi.fn();
  (store as unknown as { client: { postCommit: unknown } }).client.postCommit =
    postCommit;

  return { store, db, host, agentDID, calls, applied, fetch, postCommit };
}

const named = (store: Store, name: string) =>
  store.newResource({
    isA: server.classes.drive,
    noParent: true,
    propVals: { [core.properties.name]: name },
  });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('a commit transport', () => {
  it('saves without a server: the signed genesis goes to the host', async () => {
    const { store, agentDID, calls, applied, postCommit } =
      await embeddedStore();
    const doc = await named(store, 'Typed on the phone');

    await expect(doc.save()).resolves.toBe('persisted');

    expect(applied).toHaveLength(1);
    const genesis = applied[0];
    expect(genesis[commits.properties.isGenesis]).toBe(true);
    expect(genesis[commits.properties.subject]).toBe(doc.subject);
    expect(genesis[commits.properties.signer]).toBe(agentDID);
    expect(typeof genesis[commits.properties.signature]).toBe('string');
    expect(typeof genesis[commits.properties.loroUpdate]).toBe('string');
    // The id is the host's to give, like a server's.
    expect(genesis['@id']).toBeUndefined();
    // Signed by the host: the page never held the key.
    const methods = calls.map(([m]) => m);
    expect(methods).toContain('signBytes');
    expect(methods.indexOf('sign')).toBeLessThan(
      methods.indexOf('applyCommit'),
    );
    expect(postCommit).not.toHaveBeenCalled();
    expect(store.getSyncStatus().pendingDirtyCount).toBe(0);
  });

  it('an edit to a saved resource is a Loro update on top of the last commit', async () => {
    const { store, applied } = await embeddedStore();
    const doc = await named(store, 'Draft');
    await doc.save();

    await doc.set(core.properties.name, 'Renamed');
    await expect(doc.save()).resolves.toBe('persisted');

    expect(applied).toHaveLength(2);
    const edit = applied[1];
    expect(edit[commits.properties.isGenesis]).toBeUndefined();
    expect(edit[commits.properties.subject]).toBe(doc.subject);
    expect(typeof edit[commits.properties.loroUpdate]).toBe('string');
    expect(store.getSyncStatus().pendingDirtyCount).toBe(0);
  });

  it('typing in a document drains on its own, with no save() call', async () => {
    const { store, applied } = await embeddedStore();
    const doc = await named(store, 'Draft');
    await doc.save();

    // What the rich-text editor (loro-prosemirror) does on a keystroke: a
    // local change committed straight to the resource's Loro document.
    const loro = doc.getLoroDoc()!;
    loro.getText('documentContent').insert(0, 'typed text');
    loro.commit();

    await vi.waitFor(() => expect(applied).toHaveLength(2));
    await vi.waitFor(() =>
      expect(store.getSyncStatus().pendingDirtyCount).toBe(0),
    );
    expect(applied[1][commits.properties.subject]).toBe(doc.subject);
  });

  it('a delete goes to the host', async () => {
    const { store, applied } = await embeddedStore();
    const doc = await named(store, 'Doomed');
    await doc.save();

    await expect(doc.destroy()).resolves.toBeUndefined();

    expect(applied).toHaveLength(2);
    expect(applied[1][commits.properties.destroy]).toBe(true);
    expect(applied[1][commits.properties.subject]).toBe(doc.subject);
    expect(store.outbox.hasPending(doc.subject)).toBe(false);
  });

  it('leaves reads offline: no server, no fetch', async () => {
    const { store, fetch } = await embeddedStore();
    const doc = await named(store, 'Draft');
    await doc.save();

    expect(store.serverConnected).toBe(false);
    expect(store.getSyncStatus().serverConnected).toBe(false);
    expect(store.canCommit).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('without one a save stays offline; setting one drains what is queued', async () => {
    const { store, db, applied } = await embeddedStore({ transport: false });
    const doc = await named(store, 'Before the transport');

    expect(store.canCommit).toBe(false);
    await expect(doc.save()).resolves.toBe('offline');
    expect(applied).toHaveLength(0);
    expect(store.getSyncStatus().pendingDirtyCount).toBeGreaterThan(0);

    store.setCommitTransport(db.commitTransport);

    await vi.waitFor(() => expect(applied).toHaveLength(1));
    await vi.waitFor(() =>
      expect(store.getSyncStatus().pendingDirtyCount).toBe(0),
    );
    expect(applied[0][commits.properties.subject]).toBe(doc.subject);
  });
});

// The app's node refuses what the person may only read and keeps nothing of it.
// The page kept showing the change, and offered it to the node again and again.
describe('a change the host refuses, as the person may only read it', () => {
  async function readOnlyDoc() {
    const embed = await embeddedStore({ noServer: true });
    const { store, host } = embed;
    const doc = await named(store, 'Their title');
    await doc.save();
    host.rows.set(doc.subject, {
      jsonAd: JSON.stringify({
        '@id': doc.subject,
        [core.properties.name]: 'Their title',
        [commits.properties.lastCommit]: doc.get(commits.properties.lastCommit),
      }),
      snapshot: encodeB64(doc.getLoroDoc()!.export({ mode: 'snapshot' })),
    });
    host.readOnly = true;
    const errors: Error[] = [];
    store.on(StoreEvents.Error, e => errors.push(e));

    return { ...embed, doc, errors };
  }

  it('puts back what the host has and says so', async () => {
    const { store, host, applied, doc, errors } = await readOnlyDoc();

    await doc.set(core.properties.name, 'My title');
    await expect(doc.save()).rejects.toThrow(READ_ONLY);

    await vi.waitFor(() =>
      expect(doc.get(core.properties.name)).toBe('Their title'),
    );
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.every(isReadOnlyRefusal)).toBe(true);
    expect(store.outbox.hasPending(doc.subject)).toBe(false);
    await vi.waitFor(() => expect(store.getSaveState(doc).kind).toBe('idle'));

    // With the right given later, the next edit is only that edit.
    host.readOnly = false;
    await doc.set(core.properties.description, 'Now I may');
    await expect(doc.save()).resolves.toBe('persisted');
    expect(applied).toHaveLength(2);
    expect(applied[1][commits.properties.isGenesis]).toBeUndefined();
    expect(doc.get(core.properties.name)).toBe('Their title');
  });

  it('refuses a new resource again when it is saved again', async () => {
    const { store, host } = await readOnlyDoc();
    const draft = await named(store, 'Document');

    await expect(draft.save()).rejects.toThrow(READ_ONLY);
    expect(store.outbox.hasPending(draft.subject)).toBe(false);
    await expect(draft.save()).rejects.toThrow(READ_ONLY);

    host.readOnly = false;
    await expect(draft.save()).resolves.toBe('persisted');
  });

  it('brings back what could not be deleted', async () => {
    const { store, doc } = await readOnlyDoc();

    await expect(doc.destroy()).rejects.toThrow(READ_ONLY);

    await vi.waitFor(() => expect(store.resources.has(doc.subject)).toBe(true));
    expect(
      (await store.getResource(doc.subject)).get(core.properties.name),
    ).toBe('Their title');
  });
});

// Seen in the Flutter app: every upload in an embedded page failed with
// "a.blake3Hash is not a function".
describe('an upload in the embedded page', () => {
  const ABC_HASH =
    '6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85';
  const picture = () => new File(['abc'], 'cover.png', { type: 'image/png' });

  async function upload(optimistic: boolean) {
    const embed = await embeddedStore({ noServer: true });
    const drive = await named(embed.store, 'Photos');
    await drive.save();
    const [subject] = await embed.store.uploadFiles(
      [picture()],
      drive.subject,
      { optimistic },
    );

    return { ...embed, drive, subject };
  }

  it.each([false, true])(
    'gives the host the bytes, then the File (optimistic: %s)',
    async optimistic => {
      const { store, calls, applied, drive, subject, fetch } =
        await upload(optimistic);
      await vi.waitFor(() => expect(applied).toHaveLength(2));

      const puts = calls.filter(([method]) => method === 'putBlob');
      expect(puts).toHaveLength(1);
      const [hash, bytes] = puts[0][1] as [string, string];
      expect(bytesToHex(decodeB64(hash))).toBe(ABC_HASH);
      expect(new TextDecoder().decode(decodeB64(bytes))).toBe('abc');

      const file = store.getResourceLoading(subject);
      expect(file.getClasses()).toEqual([server.classes.file]);
      expect(file.get(core.properties.parent)).toBe(drive.subject);
      expect(file.get('https://atomicdata.dev/properties/drive')).toBe(
        drive.subject,
      );
      expect(file.get(server.properties.filename)).toBe('cover.png');
      expect(file.get(server.properties.filesize)).toBe(3);
      expect(file.get(server.properties.mimetype)).toBe('image/png');
      expect(file.get('https://atomicdata.dev/properties/blob')).toBe(
        `atomic:blob:${ABC_HASH}`,
      );
      // Synced to other devices, so never the origin this page was made with.
      expect(file.get(server.properties.downloadUrl)).toBe(
        `/download/files/${ABC_HASH}`,
      );

      const genesis = applied[1];
      expect(genesis[commits.properties.isGenesis]).toBe(true);
      expect(genesis[commits.properties.subject]).toBe(subject);
      expect(calls.findIndex(([m]) => m === 'putBlob')).toBeLessThan(
        calls.findLastIndex(([m]) => m === 'applyCommit'),
      );
      expect(JSON.stringify(calls)).not.toContain('embed.invalid');
      await vi.waitFor(() =>
        expect(store.outbox.hasPending(subject)).toBe(false),
      );
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it('says so when the host cannot do what only a page database can', async () => {
    const { store, drive } = await upload(false);

    await expect(store.exportCsv(drive.subject)).rejects.toThrow(
      'This app cannot export a table yet.',
    );
  });
});
