/**
 * A read while the server streams a drive pull to the same socket.
 *
 * Production, 21 Dec 2026: GETs took 6 s in the browser (up to 38 s) while
 * the server answered each in 16 ms. The server writes a drive's whole pull to
 * the socket at once, and a socket delivers in order, so the answer to a GET
 * sent meanwhile arrives after the last chunk. Here the link is throttled to
 * 0.5 MB/s and the pull is about 3 MB (10 MB until signed commits travelled
 * as references, `envelope-refs`): over the socket the GET would wait some
 * 6 s. It must answer beside the pull.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import { startServer, type ServerHandle } from './server-fixture.js';
import { Agent } from '../src/agent.js';
import { Store } from '../src/store.js';
import { core } from '../src/ontologies/core.js';
import { server as serverOnt } from '../src/ontologies/server.js';
import { dataBrowser } from '../src/ontologies/dataBrowser.js';

const LINK_BYTES_PER_SECOND = 500_000;

/** A TCP proxy that lets `bytesPerSecond` through from the server, per
 *  connection, and counts what the server sent. */
async function throttledProxy(target: number, bytesPerSecond: number) {
  const sockets = new Set<net.Socket>();
  const sent = { bytes: 0 };
  const tickMs = 20;
  const perTick = Math.floor((bytesPerSecond * tickMs) / 1000);

  const proxy = net.createServer(client => {
    const upstream = net.connect(target, '127.0.0.1');
    const queue: Buffer[] = [];
    sockets.add(client);
    sockets.add(upstream);
    client.pipe(upstream);

    const timer = setInterval(() => {
      let budget = perTick;

      while (budget > 0 && queue.length > 0) {
        const head = queue[0];
        const part = head.subarray(0, budget);
        client.write(part);
        budget -= part.length;

        if (part.length === head.length) queue.shift();
        else queue[0] = head.subarray(part.length);
      }
    }, tickMs);

    upstream.on('data', data => {
      sent.bytes += data.length;
      queue.push(data);
    });

    const end = () => {
      clearInterval(timer);
      client.destroy();
      upstream.destroy();
    };

    for (const socket of [client, upstream]) {
      socket.on('close', end);
      socket.on('error', end);
    }
  });

  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));

  return {
    port: (proxy.address() as net.AddressInfo).port,
    sent,
    close: () => {
      for (const socket of sockets) socket.destroy();
      proxy.close();
    },
  };
}

/** Text that does not compress, so the pull is as large as it looks. */
const noise = (bytes: number) => randomBytes(bytes).toString('base64');

describe('a GET while the drive pulls', () => {
  let handle: ServerHandle;
  let proxy: Awaited<ReturnType<typeof throttledProxy>>;
  let secret: string;
  let drive: string;
  let member: string;
  const stores: Store[] = [];

  beforeAll(async () => {
    handle = await startServer({ ATOMIC_IP: '0.0.0.0' });
    proxy = await throttledProxy(
      Number(new URL(handle.serverUrl).port),
      LINK_BYTES_PER_SECOND,
    );

    const keys = await Agent.generateKeyPair();
    const subject = `did:ad:agent:${keys.publicKey}`;
    secret = Agent.buildSecret(keys.privateKey, subject);
    const writer = new Store({ serverUrl: handle.serverUrl });
    stores.push(writer);
    writer.setServerConnected(true);
    writer.setAgent(await Agent.fromSecret(secret));

    const driveResource = await writer.newResource({
      isA: serverOnt.classes.drive,
      noParent: true,
      propVals: {
        [core.properties.name]: 'Large drive',
        [core.properties.write]: [subject],
        [core.properties.read]: [subject],
      },
    });
    await driveResource.save();
    drive = driveResource.subject;

    for (let i = 0; i < 16; i++) {
      const folder = await writer.newResource({
        isA: dataBrowser.classes.folder,
        parent: drive,
        propVals: {
          [core.properties.name]: `Folder ${i}`,
          [core.properties.description]: noise(120_000),
        },
      });
      await folder.save();
      member ??= folder.subject;
    }
  }, 300_000);

  afterAll(async () => {
    for (const store of stores) store.disconnect();
    proxy?.close();
    await delay(200);
    await handle?.stop();
  });

  it('is answered beside the pull, not after it', async () => {
    const reader = new Store({
      serverUrl: `http://localhost:${proxy.port}`,
      agent: await Agent.fromSecret(secret),
    });
    stores.push(reader);

    for (let i = 0; i < 100 && !reader.getSyncStatus().serverConnected; i++)
      await delay(100);

    const ws = reader.getDefaultWebSocket()!;
    const before = proxy.sent.bytes;
    await ws.resyncDrive(drive);

    for (let i = 0; i < 250 && !ws.receivingPull; i++) await delay(20);

    expect(ws.receivingPull, 'the server is streaming the pull').toBe(true);
    const start = performance.now();
    const read = await reader.fetchResourceFromServer(member, {
      setLoading: true,
    });
    const ms = performance.now() - start;
    const pulled = proxy.sent.bytes - before;

    expect(read.error).toBeUndefined();
    expect(read.get(core.properties.name)).toBe('Folder 0');
    // What the socket had to deliver ahead of an answer sent there.
    expect(pulled).toBeGreaterThan(5 * LINK_BYTES_PER_SECOND);
    expect(ms).toBeLessThan(3000);
  }, 120_000);

  // Over the socket the COMMIT_OK arrived behind the pull: the save waited
  // out the 10 s timeout and the commit was then posted a second time.
  it('acknowledges a save beside the pull, not after it', async () => {
    const editor = new Store({
      serverUrl: `http://localhost:${proxy.port}`,
      agent: await Agent.fromSecret(secret),
    });
    stores.push(editor);

    for (let i = 0; i < 100 && !editor.getSyncStatus().serverConnected; i++)
      await delay(100);

    const ws = editor.getDefaultWebSocket()!;
    await ws.resyncDrive(drive);

    for (let i = 0; i < 250 && !ws.receivingPull; i++) await delay(20);

    expect(ws.receivingPull, 'the server is streaming the pull').toBe(true);
    const folder = await editor.newResource({
      isA: dataBrowser.classes.folder,
      parent: drive,
      propVals: { [core.properties.name]: 'Made during the pull' },
    });
    const start = performance.now();
    await folder.save();
    const ms = performance.now() - start;

    expect(ws.receivingPull, 'the pull is still streaming').toBe(true);
    expect(ms).toBeLessThan(3000);
  }, 120_000);
});
