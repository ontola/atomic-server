/**
 * Envelope references in a drive pull (`envelope-refs`).
 *
 * The server sends the signed commit of an edit without its `loroUpdate`, as a
 * reference into the Loro history of the same push. The local database (WASM,
 * 32-bit) exports those changes again and must get the signed bytes back, or
 * the envelope is dropped and History shows no signer for the edit. A signed
 * creation is a Loro snapshot, which the server cannot rebuild from what a
 * browser signed: it still arrives whole.
 */
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startServer, type ServerHandle } from './server-fixture.js';
import { Agent } from '../src/agent.js';
import type { ClientDbWorker } from '../src/client-db.js';
import { NodeClientDb } from '../src/client-db.node.js';
import { Store } from '../src/store.js';
import { core } from '../src/ontologies/core.js';
import { server as serverOnt } from '../src/ontologies/server.js';
import { dataBrowser } from '../src/ontologies/dataBrowser.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const wasmPath = path.resolve(here, '../../../wasm/pkg/atomic_wasm_bg.wasm');

describe('envelope references in a drive pull', () => {
  let handle: ServerHandle;
  const stores: Store[] = [];

  beforeAll(async () => {
    handle = await startServer({ ATOMIC_IP: '0.0.0.0' });
  }, 120_000);

  afterAll(async () => {
    for (const store of stores) store.disconnect();
    await delay(200);
    await handle?.stop();
  });

  it('the local database rebuilds and keeps a referenced edit', async () => {
    const keys = await Agent.generateKeyPair();
    const subject = `did:ad:agent:${keys.publicKey}`;
    const secret = Agent.buildSecret(keys.privateKey, subject);
    const writer = new Store({ serverUrl: handle.serverUrl });
    stores.push(writer);
    writer.setServerConnected(true);
    writer.setAgent(await Agent.fromSecret(secret));

    const drive = await writer.newResource({
      isA: serverOnt.classes.drive,
      noParent: true,
      propVals: {
        [core.properties.name]: 'Drive',
        [core.properties.write]: [subject],
        [core.properties.read]: [subject],
      },
    });
    await drive.save();

    const created = await writer.newResource({
      isA: dataBrowser.classes.folder,
      parent: drive.subject,
      propVals: { [core.properties.name]: 'Never edited' },
    });
    await created.save();

    const edited = await writer.newResource({
      isA: dataBrowser.classes.folder,
      parent: drive.subject,
      propVals: { [core.properties.name]: 'Before' },
    });
    await edited.save();
    await edited.set(core.properties.name, 'After '.repeat(200));
    await edited.save();

    const clientDb = new NodeClientDb({ wasmPath, baseUrl: handle.serverUrl });
    await clientDb.init();
    const received: Array<{ subject: string; json: string }> = [];
    let kept = 0;
    const importEnvelopes = clientDb.importEnvelopes.bind(clientDb);

    clientDb.importEnvelopes = async envelopes => {
      received.push(...envelopes);
      const count = await importEnvelopes(envelopes);
      kept += count;

      return count;
    };

    const reader = new Store({
      serverUrl: handle.serverUrl,
      agent: await Agent.fromSecret(secret),
    });
    stores.push(reader);
    reader.setClientDb(clientDb as unknown as ClientDbWorker);

    for (let i = 0; i < 100 && !reader.getSyncStatus().serverConnected; i++)
      await delay(100);

    await reader.getDefaultWebSocket()!.resyncDrive(drive.subject);

    const bare = (s: string) => s.replace(/^(did:ad:|atomic:)/, '');
    const of = (s: string) =>
      received.filter(e => bare(e.subject) === bare(s)).map(e => e.json);

    for (let i = 0; i < 300 && of(edited.subject).length === 0; i++)
      await delay(100);
    // The envelopes go in once the pull is quiet, a slice at a time.
    for (let i = 0; i < 100 && kept < received.length; i++) await delay(100);

    const [reference] = of(edited.subject);
    expect(reference, 'the edit arrived as a reference').toContain(
      '"loroUpdateSpan"',
    );
    expect(reference).not.toContain('properties/loroUpdate"');

    const [whole] = of(created.subject);
    expect(whole, 'a creation signed in a browser arrives whole').toContain(
      'properties/loroUpdate"',
    );

    expect(kept, 'every envelope verified and was kept').toBe(received.length);
    const stored = await clientDb.envelopesFor([edited.subject]);
    const [json] = Object.values(stored).flat();
    expect(json, 'stored as the full signed commit').toContain(
      'properties/loroUpdate"',
    );
    const update = JSON.parse(json)[
      'https://atomicdata.dev/properties/loroUpdate'
    ] as string;
    expect(Buffer.from(update, 'base64').toString('latin1')).toContain(
      'After After',
    );
  }, 120_000);
});
