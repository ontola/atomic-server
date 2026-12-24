/**
 * The signed document may arrive over WebSocket while the attachment PUT
 * fails. Retrying the same queue entry must fill the server's missing blob.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

import { startServer, type ServerHandle } from './server-fixture.js';
import { Agent } from '../src/agent.js';
import { SaveQueuedError } from '../src/resource.js';
import { Store } from '../src/store.js';
import { NodeClientDb } from '../src/client-db.node.js';
import type { ClientDbWorker } from '../src/client-db.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const wasmPath = path.resolve(here, '../../../wasm/pkg/atomic_wasm_bg.wasm');

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

describe('upload offline → reconnect → server has blob', () => {
  let server: ServerHandle;

  beforeAll(async () => {
    server = await startServer();
  }, 120_000);

  afterAll(async () => {
    await server?.stop();
  });

  it('queues blob locally while offline, syncs on reconnect, serves via /download', async () => {
    const agent = await Agent.fromSecret(server.agentSecret);

    const clientDb = new NodeClientDb({
      wasmPath,
      baseUrl: server.serverUrl,
    });
    await clientDb.init();

    const store = new Store({ serverUrl: server.serverUrl, agent });
    store.setClientDb(clientDb as unknown as ClientDbWorker);

    // Leave the socket open so the file commit can reach the server.
    await delay(500);

    // See upload-roundtrip: the home drive is the key-derived one.
    const drive = (await store.ensurePrivateDrive()).subject;

    // ---- 1. Go "offline" by failing every fetch ----
    const realFetch = globalThis.fetch.bind(globalThis);
    let online = false;
    let failedPuts = 0;
    store.injectFetch(((input: RequestInfo | URL, init?: RequestInit) => {
      if (!online) {
        if (init?.method === 'PUT') failedPuts++;
        // Match the browser's canonical error so `isNetworkError` in
        // resource.ts catches it and routes the save through the
        // mark-dirty path.
        return Promise.reject(new TypeError('Failed to fetch'));
      }

      return realFetch(input, init);
    }) as typeof fetch);

    const data = new Uint8Array([42, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const file = new File([data], 'offline-then-online.bin', {
      type: 'application/octet-stream',
    });

    // The document arrives over the socket but its bytes do not, so the save
    // is not finished.
    await expect(store.uploadFiles([file], drive)).rejects.toBeInstanceOf(
      SaveQueuedError,
    );
    expect(failedPuts).toBeGreaterThan(0);
    expect(store.outbox.size).toBeGreaterThan(0);
    const hashBytes = await clientDb.blake3Hash(data);
    const hex = bytesToHex(hashBytes);
    const localBlob = await clientDb.getBlob(hashBytes);
    expect(localBlob, 'blob must be stored locally').toBeTruthy();

    // The download URL should NOT serve the bytes yet — server hasn't seen
    // them. We use the real fetch directly so the offline override doesn't
    // interfere with this assertion.
    const downloadUrl = `${server.serverUrl}/download/files/${hex}`;
    const offlineRes = await realFetch(downloadUrl);
    expect(
      offlineRes.status,
      'server must not have the blob during the offline window',
    ).not.toBe(200);

    // ---- 3. Reconnect ----
    online = true;
    // The save path flips `serverConnected` to false on the network error.
    // We need to flip it back so syncDirtyResources actually pushes commits
    // instead of taking the offline-local branch again.
    store.setServerConnected(true);

    await store.syncDirtyResources();

    // ---- 4. Poll /download/files/<hash> until the bytes show up ----
    const deadline = Date.now() + 15_000;
    let lastStatus = 0;

    while (Date.now() < deadline) {
      const res = await realFetch(downloadUrl);
      lastStatus = res.status;

      if (res.ok) {
        const buf = new Uint8Array(await res.arrayBuffer());
        expect(Array.from(buf)).toEqual(Array.from(data));
        await vi.waitFor(() => expect(store.outbox.size).toBe(0), {
          timeout: 5000,
        });
        // Close the WS — destroying the WASM clientDb here would race
        // with pending callbacks. The vitest fork exits on file end and
        // GCs the WASM module cleanly.
        store.disconnect();

        return;
      }

      await delay(250);
    }

    store.disconnect();
    throw new Error(
      `download never returned bytes after reconnect (last status: ${lastStatus})`,
    );
  }, 60_000);
});
