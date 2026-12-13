/**
 * The agent shell (`runShell`) against the real WASM local database and a
 * real server: what a script writes is in this store at once, reaches the
 * server signed by the agent, and is read by a second client that holds
 * nothing but the secret. An edit to an existing resource can be held for
 * review, and a script without the right to write changes nothing.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

import { startServer, type ServerHandle } from './server-fixture.js';
import { Agent } from '../src/agent.js';
import { NodeClientDb } from '../src/client-db.node.js';
import type { ClientDbWorker } from '../src/client-db.js';
import { core } from '../src/ontologies/core.js';
import type { Resource } from '../src/resource.js';
import { canRunShell, runShell, SHELL_COMMANDS } from '../src/shell.js';
import { Store } from '../src/store.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const wasmPath = path.resolve(here, '../../../wasm/pkg/atomic_wasm_bg.wasm');

async function until(
  what: string,
  check: () => boolean | Promise<boolean>,
  wallMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + wallMs;

  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(100);
  }

  throw new Error(`Timed out after ${wallMs} ms waiting for: ${what}`);
}

describe('agent shell in the local database', () => {
  let server: ServerHandle;
  let store: Store;
  let other: Store;
  let drive: string;

  /** What a client that only has the secret reads from the server. */
  async function onServer(subject: string): Promise<Resource> {
    return other.fetchResourceFromServer(subject, { noWebSocket: true });
  }

  beforeAll(async () => {
    server = await startServer();

    const clientDb = new NodeClientDb({
      wasmPath,
      baseUrl: server.serverUrl,
    });
    await clientDb.init();

    store = new Store({
      serverUrl: server.serverUrl,
      agent: await Agent.fromSecret(server.agentSecret),
    });
    store.setClientDb(clientDb as unknown as ClientDbWorker);
    other = new Store({
      serverUrl: server.serverUrl,
      agent: await Agent.fromSecret(server.agentSecret),
    });
    await delay(500);
    drive = (await store.ensurePrivateDrive()).subject;
  }, 120_000);

  afterAll(async () => {
    store?.disconnect();
    other?.disconnect();
    await server?.stop();
  });

  it('a script creates and edits a resource; the store and a second client see it', async () => {
    expect(canRunShell(store)).toBe(true);

    const ran = await runShell(
      store,
      `id=$(create --class folder name=Plans | jq -r '.["@id"]')
set "$id" description="first quarter" > /dev/null
cat "$id" | jq -r '.name + ": " + .description'
echo "$id"`,
      { drive, write: true },
    );

    expect(ran.stderr).toBe('');
    expect(ran.exitCode).toBe(0);
    expect(ran.unsaved).toEqual([]);

    const [line, subject] = ran.stdout.trim().split('\n');
    expect(line).toBe('Plans: first quarter');
    expect(ran.changed).toEqual([subject]);

    // In this store without a fetch, as an edit made in the app would be.
    const mine = store.resources.get(subject);
    expect(mine?.get(core.properties.name)).toBe('Plans');
    expect(mine?.get(core.properties.description)).toBe('first quarter');
    expect(mine?.get(core.properties.parent)).toBe(drive);

    // On the server, for another client of the same person.
    await until('the second client reads the folder', async () => {
      const theirs = await onServer(subject);

      return (
        !theirs.error &&
        theirs.get(core.properties.description) === 'first quarter'
      );
    });
    expect((await onServer(subject)).get(core.properties.name)).toBe('Plans');
    expect(store.outbox.getEntry(subject)).toBeUndefined();

    // An edit made in the app is what the next script reads.
    await mine!.set(core.properties.name, 'Plans 2027');
    await mine!.save();
    const read = await runShell(store, `cat ${subject} | jq -r .name`, {
      drive,
    });
    expect(read.stdout).toBe('Plans 2027\n');

    // The short ref the assistant is given for a resource names it too.
    const ref = `#${subject.replace(/^(atomic:|did:ad:)/, '').slice(0, 10)}`;
    const byRef = await runShell(store, `cat ${ref} | jq -r .name`, { drive });
    expect(byRef.stdout).toBe('Plans 2027\n');
  }, 60_000);

  it('the commands a model is told about are the shell\u2019s own', async () => {
    const help = (await runShell(store, 'help', { drive })).stdout;

    for (const line of SHELL_COMMANDS.split('\n')) {
      expect(help).toContain(line);
    }
  });

  it('an edit to an existing resource can be held for review', async () => {
    const folder = await store.newResource({
      parent: drive,
      isA: 'https://atomicdata.dev/classes/Folder',
      propVals: { [core.properties.name]: 'Budget' },
    });
    await folder.save();
    const subject = folder.subject;
    const originals: Resource[] = [];

    const ran = await runShell(store, `set ${subject} name="Budget 2027"`, {
      drive,
      write: true,
      holdEdit: original => originals.push(original),
    });

    expect(ran.exitCode).toBe(0);
    expect(ran.changed).toEqual([subject]);
    expect(ran.held).toEqual([subject]);
    // Shown in the app, with the state before it for the review.
    expect(originals.map(o => o.get(core.properties.name))).toEqual(['Budget']);
    expect(folder.get(core.properties.name)).toBe('Budget 2027');
    expect(folder.hasUnsavedChanges()).toBe(true);
    // Not sent until the person accepts.
    await delay(1000);
    expect((await onServer(subject)).get(core.properties.name)).toBe('Budget');

    await folder.save();
    await until('the accepted edit is on the server', async () => {
      return (
        (await onServer(subject)).get(core.properties.name) === 'Budget 2027'
      );
    });
  }, 60_000);

  it('a script that may not write changes nothing, and deleting and sharing are refused', async () => {
    const before = await runShell(store, 'ls | jq -r .name | sort', { drive });
    expect(before.exitCode).toBe(0);

    const readOnly = await runShell(store, 'create --class folder name=Nope', {
      drive,
    });
    expect(readOnly.exitCode).not.toBe(0);
    expect(readOnly.changed).toEqual([]);

    const first = (
      await runShell(store, `ls | jq -r '.["@id"]' | head -1`, { drive })
    ).stdout.trim();
    const destroy = await runShell(store, `destroy ${first}`, {
      drive,
      write: true,
    });
    expect(destroy.exitCode).not.toBe(0);
    expect(destroy.stderr).toContain('cannot delete');

    const share = await runShell(
      store,
      `share ${first} --read ${store.getAgent()!.subject}`,
      { drive, write: true },
    );
    expect(share.exitCode).not.toBe(0);
    expect(share.stderr).toContain('cannot change who has access');

    const after = await runShell(store, 'ls | jq -r .name | sort', { drive });
    expect(after.stdout).toBe(before.stdout);
  }, 60_000);
});
