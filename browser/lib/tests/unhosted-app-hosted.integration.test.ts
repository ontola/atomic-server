/**
 * A drive that no server hosts, with an app in it, moves to a server.
 *
 * The app's agent has its own profile in that drive, and a server takes an
 * Agent resource only from the agent itself. Its key was never kept, so the
 * profile never arrives; that must not keep the drive off the server.
 */

import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

import { startServer, type ServerHandle } from './server-fixture.js';
import { Agent } from '../src/agent.js';
import { signRequest } from '../src/authentication.js';
import type { ClientDbWorker } from '../src/client-db.js';
import { NodeClientDb } from '../src/client-db.node.js';
import { JSCryptoProvider } from '../src/CryptoProvider.js';
import { errorMessageFromResponse } from '../src/error.js';
import { core } from '../src/ontologies/core.js';
import { createLocalFirstApp, reissueAppKey } from '../src/plugin-app.js';
import type { SchemaStore } from '../src/plugin-schema.js';
import { Store } from '../src/store.js';
import { agentSubject } from '../src/subject.js';

const wasmPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../wasm/pkg/atomic_wasm_bg.wasm',
);

let node: ServerHandle;
let store: Store;
let agent: Agent;
let db: NodeClientDb;

beforeAll(async () => {
  node = await startServer();
  const { privateKey } = await Agent.generateKeyPair();
  const provider = new JSCryptoProvider(privateKey);
  agent = new Agent(provider, agentSubject(await provider.getPublicKey()));
  db = new NodeClientDb({ wasmPath, baseUrl: node.serverUrl });
  await db.init();
  store = new Store({ serverUrl: node.serverUrl, agent });
  store.setClientDb(db as unknown as ClientDbWorker);
  await store.waitForServerConnected(10_000);
  await vi.waitFor(
    () => expect(store.getDefaultWebSocket()?.readyState).toBe(1),
    10_000,
  );
}, 180_000);

afterAll(async () => {
  store?.disconnect();
  await delay(300);
  await node?.stop();
});

async function post(endpoint: string, value: object) {
  const url = node.serverUrl + endpoint;
  const body = JSON.stringify(value);
  const headers = await signRequest(url, agent, {}, { method: 'POST', body });
  const response = await fetch(url, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body,
  });
  const text = await response.text();

  return response.ok
    ? (JSON.parse(text) as { subject: string })
    : { refused: errorMessageFromResponse(text, response.status) };
}

const unhostedDrive = async () =>
  (
    await store.createDrive('On this device', {
      personal: false,
      unhosted: true,
    })
  ).subject;

it('hosts a drive with an app, which then gets a key and writes', async () => {
  const drive = await unhostedDrive();
  const schemaStore = store as unknown as SchemaStore;
  const made = await createLocalFirstApp(schemaStore, {
    drive,
    name: 'Habits',
    source: 'export function view() {}',
  });
  const first = await made.deliver();

  await store.syncDriveToServerAndVerify(drive);
  expect(store.isUnhostedDrive(drive)).toBe(false);

  const ref = { drive, app: made.app };
  const row = {
    ...ref,
    op: 'create',
    parent: made.data,
    isA: [made.rowClass],
    propVals: { [core.properties.name]: 'Run' },
  };
  // The refusal for which the web app makes a new key (`missingAppKey.ts`).
  expect(await post('/app-write', row)).toEqual({
    refused: expect.stringContaining('This app has no key of its own'),
  });

  const key = await reissueAppKey(schemaStore, ref);
  expect(key!.previous).toEqual([first.agent]);
  await post('/app-agent', {
    ...ref,
    secret: key!.secret,
    initializeOnly: true,
  });

  const written = await post('/app-write', row);
  expect(written).toEqual({ subject: expect.any(String) });
  const { subject } = written as { subject: string };
  expect((await store.readServerSnapshot(subject))[core.properties.name]).toBe(
    'Run',
  );
}, 120_000);

it('keeps the drive here while the server lacks an ordinary item', async () => {
  const drive = await unhostedDrive();
  const vectors = db.getVersionVectorsForDrive.bind(db);
  const spy = vi
    .spyOn(db, 'getVersionVectorsForDrive')
    .mockImplementation(async subject => ({
      ...(await vectors(subject)),
      ['atomic:' + 'A'.repeat(86)]: { '1': 1 },
    }));

  await expect(store.syncDriveToServerAndVerify(drive, 5_000)).rejects.toThrow(
    'missing 1 item',
  );
  expect(store.isUnhostedDrive(drive)).toBe(true);
  spy.mockRestore();
}, 60_000);
