/**
 * The agent shell (`runShell`) against the real WASM local database and a
 * real server: what a script writes is in this store at once, reaches the
 * server signed by the agent, and is read by a second client that holds
 * nothing but the secret. An edit to an existing resource is saved at once
 * and can be undone, and a script without the right to write changes nothing.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

import { startServer, type ServerHandle } from './server-fixture.js';
import { Agent } from '../src/agent.js';
import { parseCommitJSON } from '../src/commit.js';
import { NodeClientDb } from '../src/client-db.node.js';
import type { ClientDbWorker } from '../src/client-db.js';
import { core } from '../src/ontologies/core.js';
import { createApp } from '../src/plugin-app.js';
import type { Resource } from '../src/resource.js';
import {
  canRunShell,
  runShell,
  setShellRunner,
  SHELL_COMMANDS,
} from '../src/shell.js';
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
      // The shell itself does not know that the page asks the person first.
      expect(help).toContain(
        line.includes('destroy ') ? 'destroy SUBJECT...' : line,
      );
    }
  });

  /** A folder saved from the app, so the server and the database hold it. */
  async function savedFolder(name: string, parent = drive): Promise<Resource> {
    const folder = await store.newResource({
      parent,
      isA: 'https://atomicdata.dev/classes/Folder',
      propVals: { [core.properties.name]: name },
    });
    await folder.save();

    return folder;
  }

  /** Runs a script that edits, and gives what the review is told. */
  async function edit(script: string, inDrive = drive) {
    const edits: Array<{ before: Resource; undo: () => Promise<void> }> = [];
    const ran = await runShell(store, script, {
      drive: inDrive,
      write: true,
      onEdit: (before, undo) => edits.push({ before, undo }),
    });
    expect(ran.stderr).toBe('');

    return { ran, edits };
  }

  it('an edit by a script is saved at once and Undo takes it back, on the server too', async () => {
    const folder = await savedFolder('Budget');
    const subject = folder.subject;
    const nameOnServer = async () =>
      (await onServer(subject)).get(core.properties.name);
    await until('the folder is on the server', async () => {
      return (await nameOnServer()) === 'Budget';
    });

    const { ran, edits } = await edit(`set ${subject} name="Budget 2027"`);

    expect(ran.changed).toEqual([subject]);
    // Shown in the app, with the state before it for the review.
    expect(edits.map(e => e.before.get(core.properties.name))).toEqual([
      'Budget',
    ]);
    expect(folder.get(core.properties.name)).toBe('Budget 2027');
    // Saved without anyone accepting it.
    await until('the edit is on the server', async () => {
      return (await nameOnServer()) === 'Budget 2027';
    });
    expect(store.outbox.getEntry(subject)).toBeUndefined();

    // What a reload shows is what the server has: a store that starts from
    // the same database reads the edit, and has nothing left to send.
    const reloaded = new Store({
      serverUrl: server.serverUrl,
      agent: await Agent.fromSecret(server.agentSecret),
    });
    reloaded.setClientDb(store.getClientDb()!);
    await reloaded.outbox.whenHydrated();
    const again = await reloaded.getResource(subject);
    expect(again.get(core.properties.name)).toBe(await nameOnServer());
    expect(reloaded.outbox.getEntry(subject)).toBeUndefined();
    reloaded.disconnect(false);

    await edits[0].undo();
    expect(folder.get(core.properties.name)).toBe('Budget');
    await until('the undo is on the server', async () => {
      return (await nameOnServer()) === 'Budget';
    });

    // A reconcile sends what the database holds beyond the server. It must
    // not bring the undone edit back.
    expect(store.getDefaultWebSocket()!.readyState).toBe(WebSocket.OPEN);
    await store.getDefaultWebSocket()!.resyncDrive(drive);
    await delay(1500);
    expect(await nameOnServer()).toBe('Budget');
    expect(
      (await runShell(store, `cat ${subject} | jq -r .name`, { drive })).stdout,
    ).toBe('Budget\n');
  }, 60_000);

  /** A folder on the server whose name a script changed, with the review's undo. */
  async function renamedByScript(name: string) {
    const folder = await savedFolder(name);
    const subject = folder.subject;
    const read = async (property: string) =>
      (await onServer(subject)).get(property);
    await until('the folder is on the server', async () => {
      return (await read(core.properties.name)) === name;
    });
    const { edits } = await edit(`set ${subject} name="${name} by script"`);
    await until('the edit is on the server', async () => {
      return (await read(core.properties.name)) === `${name} by script`;
    });

    return { folder, subject, read, undo: edits[0].undo };
  }

  it('Undo leaves what the person changed after the script: another property', async () => {
    const { folder, read, undo } = await renamedByScript('Travel');

    await folder.set(core.properties.description, 'typed by the person');
    await folder.save();
    await undo();

    expect(folder.get(core.properties.name)).toBe('Travel');
    expect(folder.get(core.properties.description)).toBe('typed by the person');
    await until('the undo is on the server', async () => {
      return (await read(core.properties.name)) === 'Travel';
    });
    expect(await read(core.properties.description)).toBe('typed by the person');
  }, 60_000);

  it('Undo leaves what the person changed after the script: the same property keeps the later value', async () => {
    const { folder, subject, read, undo } = await renamedByScript('Garden');

    await folder.set(core.properties.name, 'Garden by the person');
    await folder.save();
    await until('the person\u2019s name is on the server', async () => {
      return (await read(core.properties.name)) === 'Garden by the person';
    });
    await undo();

    expect(folder.get(core.properties.name)).toBe('Garden by the person');
    await store.syncDirtyResources();
    expect(store.outbox.getEntry(subject)).toBeUndefined();
    expect(await read(core.properties.name)).toBe('Garden by the person');
  }, 60_000);

  it('Undo leaves a change that arrived from another client after the script', async () => {
    const { folder, subject, read, undo } = await renamedByScript('Recipes');

    const theirs = await other.getResource(subject);
    await theirs.set(core.properties.description, 'from the other device');
    await theirs.save();
    await until('the other client\u2019s change is on the server', async () => {
      return (
        (await read(core.properties.description)) === 'from the other device'
      );
    });
    // It reaches this store from the server, as its changes do on a sync.
    await store.fetchResourceFromServer(subject);
    expect(store.resources.get(subject)).toBe(folder);
    expect(folder.get(core.properties.description)).toBe(
      'from the other device',
    );
    await undo();

    expect(folder.get(core.properties.name)).toBe('Recipes');
    expect(folder.get(core.properties.description)).toBe(
      'from the other device',
    );
    await until('the undo is on the server', async () => {
      return (await read(core.properties.name)) === 'Recipes';
    });
    expect(await read(core.properties.description)).toBe(
      'from the other device',
    );
  }, 60_000);

  it('an edit that is undone before it was sent leaves the server as it was', async () => {
    const folder = await savedFolder('Roadmap');
    const subject = folder.subject;
    await until('the folder is on the server', async () => {
      return (await onServer(subject)).get(core.properties.name) === 'Roadmap';
    });
    const before = (await onServer(subject)).get(core.properties.description);

    // The server cannot be reached while the script runs and Undo is pressed.
    const postCommit = store.postCommit.bind(store);
    let refused = 0;
    store.postCommit = async () => {
      refused++;
      throw new TypeError('fetch failed');
    };

    try {
      const { edits } = await edit(
        `set ${subject} name="Roadmap 2027" description="draft"`,
      );
      expect(folder.get(core.properties.name)).toBe('Roadmap 2027');
      expect(refused).toBeGreaterThan(0);
      expect(store.outbox.getEntry(subject)).toBeDefined();
      await edits[0].undo().catch(() => {});
      expect(folder.get(core.properties.name)).toBe('Roadmap');
    } finally {
      store.postCommit = postCommit;
    }

    await until('the queue is empty', async () => {
      await store.syncDirtyResources().catch(() => {});

      return store.outbox.getEntry(subject) === undefined;
    });
    await store.getDefaultWebSocket()!.resyncDrive(drive);
    await delay(1500);

    const theirs = await onServer(subject);
    expect(theirs.get(core.properties.name)).toBe('Roadmap');
    expect(theirs.get(core.properties.description)).toBe(before);
  }, 60_000);

  it('a resource the app has not opened is edited, sent and undone the same way', async () => {
    const subject = (await savedFolder('Archive')).subject;
    const nameOnServer = async () =>
      (await onServer(subject)).get(core.properties.name);
    await until('the folder is on the server and in the database', async () => {
      const stored = await runShell(store, `cat ${subject} | jq -r .name`, {
        drive,
      });

      return (
        stored.stdout === 'Archive\n' && (await nameOnServer()) === 'Archive'
      );
    });
    // As after a reload that showed another page: only the database has it.
    store.resources.delete(subject);

    const { edits } = await edit(`set ${subject} name="Archive 2027"`);

    expect(edits.map(e => e.before.get(core.properties.name))).toEqual([
      'Archive',
    ]);
    await until('the edit is on the server', async () => {
      return (await nameOnServer()) === 'Archive 2027';
    });

    await edits[0].undo();
    await until('the undo is on the server', async () => {
      return (await nameOnServer()) === 'Archive';
    });
  }, 60_000);

  it('on a drive no server hosts, a script edits and Undo takes it back', async () => {
    const local = await store.createDrive('On this device', {
      personal: false,
      unhosted: true,
    });
    expect(store.isUnhostedSubject(local.subject)).toBe(true);
    const folder = await savedFolder('Notes', local.subject);
    const subject = folder.subject;
    const stored = async () =>
      (
        await runShell(store, `cat ${subject} | jq -r .name`, {
          drive: local.subject,
        })
      ).stdout;
    await until('the folder is in the database', async () => {
      return (await stored()) === 'Notes\n';
    });

    const { edits } = await edit(
      `set ${subject} name="Notes 2027"`,
      local.subject,
    );
    expect(edits).toHaveLength(1);
    expect(folder.get(core.properties.name)).toBe('Notes 2027');
    expect(await stored()).toBe('Notes 2027\n');
    expect(store.outbox.getEntry(subject)).toBeUndefined();

    await edits[0].undo();
    expect(folder.get(core.properties.name)).toBe('Notes');
    await until('the undo is in the database', async () => {
      return (await stored()) === 'Notes\n';
    });
    expect((await onServer(subject)).error).toBeDefined();
  }, 60_000);

  it('an app is read with cat: its fields, its source and the table its rows are in', async () => {
    const source = 'export function view() {\n  return "Hello";\n}\n';
    const created = await createApp(store, {
      drive,
      name: 'Feeding log',
      emoji: '\u{1F37C}',
      source,
      rowName: { singular: 'Feeding', plural: 'Feedings' },
    });
    await until('the app is in the database', async () => {
      const stored = await runShell(
        store,
        `cat ${created.entrypoint} | jq -r '.["plugin-source"] | length'`,
        { drive },
      );

      return stored.stdout.trim() === String(source.length);
    });

    // The recipes the assistant is given in place of describe_app.
    const fields = await runShell(
      store,
      `cat ${created.app} | jq -c '{name, emoji, description, entrypoint, data: .["app-data"]}'`,
      { drive },
    );
    expect(fields.stderr).toBe('');
    expect(JSON.parse(fields.stdout)).toEqual({
      name: 'Feeding log',
      emoji: '\u{1F37C}',
      description: null,
      entrypoint: created.entrypoint,
      data: created.data,
    });

    const read = await runShell(
      store,
      `cat "$(cat ${created.app} | jq -r .entrypoint)" | jq -r '.["plugin-source"]'`,
      { drive },
    );
    expect(read.stderr).toBe('');
    expect(read.stdout).toBe(`${source}\n`);

    const rows = await runShell(
      store,
      `cat "$(cat "$(cat ${created.app} | jq -r '.["app-data"]')" | jq -r .classtype)" | jq -r .name`,
      { drive },
    );
    expect(rows.stdout).toBe('Feeding\n');
  }, 60_000);

  it('a script that may not write changes nothing; deleting and granting are refused, moving is not', async () => {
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
    // Handed back for the caller to ask about: nothing is gone.
    expect(destroy.exitCode).toBe(0);
    expect(destroy.deletes).toEqual([first]);
    expect(destroy.changed).toEqual([]);

    const share = await runShell(
      store,
      `share ${first} --read ${store.getAgent()!.subject}`,
      { drive, write: true },
    );
    expect(share.exitCode).not.toBe(0);
    expect(share.stderr).toContain('cannot change the grants');

    const after = await runShell(store, 'ls | jq -r .name | sort', { drive });
    expect(after.stdout).toBe(before.stdout);

    // Moving a resource to another folder is not a change of grants.
    const moved = await runShell(
      store,
      `a=$(create --class folder name=Inbox | jq -r '.["@id"]')
b=$(create --class folder name=Letter | jq -r '.["@id"]')
set "$b" parent="$a" > /dev/null
cat "$b" | jq -r --arg a "$a" '.parent == $a'`,
      { drive, write: true },
    );
    expect(moved.stderr).toBe('');
    expect(moved.stdout).toBe('true\n');
  }, 60_000);

  // The desktop app: a page without a local database, on a server that runs
  // the script itself. The node's part (`run_for_page` in `atomic_lib`) is
  // played here by the database above plus a commit per write.
  it('a script the server ran is shown, not sent again, and Undo takes it back', async () => {
    const page = new Store({
      serverUrl: server.serverUrl,
      agent: await Agent.fromSecret(server.agentSecret),
      requireOnlineWrites: true,
    });
    const folder = await savedFolder('Ledger');
    const closed = await savedFolder('Closed');
    await until('the server has the folders', async () => {
      return !(await onServer(closed.subject)).error;
    });
    setShellRunner(page, async ({ write, ...run }) => {
      const json = await store.getClientDb()!.sh({
        ...run,
        signKey: write ? await store.getAgent()!.signingKey() : undefined,
      });

      for (const commit of JSON.parse(json).commits)
        await store.postCommit(
          parseCommitJSON(commit),
          `${server.serverUrl}/commit`,
        );

      return json;
    });
    expect(canRunShell(page)).toBe(true);

    page.setDrive(drive);
    expect(await page.waitForServerConnected(10_000)).toBe(true);
    await until('the page works on this server', () => {
      return page.canCommitSubject(drive);
    });
    const open = await page.getResource(folder.subject);
    const posted: string[] = [];
    const postCommit = page.postCommit.bind(page);

    page.postCommit = async (commit, endpoint) => {
      posted.push(commit.subject);

      return postCommit(commit, endpoint);
    };

    const edits: Array<{ before: Resource; undo: () => Promise<void> }> = [];
    const ran = await runShell(
      page,
      `set ${folder.subject} name="Ledger 2027" > /dev/null
set ${folder.subject} description=numbers > /dev/null
set ${closed.subject} name="Closed 2027" > /dev/null
create --class folder name=Made | jq -r '.["@id"]'`,
      {
        drive,
        write: true,
        onEdit: (before, undo) => edits.push({ before, undo }),
      },
    );
    const made = ran.stdout.trim();

    expect(ran.stderr).toBe('');
    expect(ran.created).toEqual([made]);
    expect(new Set(ran.changed)).toEqual(
      new Set([made, folder.subject, closed.subject]),
    );
    expect(open.get(core.properties.name)).toBe('Ledger 2027');
    expect(open.get(core.properties.description)).toBe('numbers');
    expect(page.resources.get(made)?.get(core.properties.name)).toBe('Made');
    expect(edits.map(e => e.before.get(core.properties.name))).toEqual([
      'Ledger',
      'Closed',
    ]);
    // The server has it all: nothing waits and nothing went out.
    expect(page.outbox.pending()).toEqual([]);
    expect(posted).toEqual([]);

    // An edit on top of it is an ordinary save.
    await open.set(core.properties.description, 'typed by the person');
    await open.save();
    await edits[0].undo();
    await edits[1].undo();
    expect(open.get(core.properties.name)).toBe('Ledger');
    await until('the undo is on the server', async () => {
      const [first, second] = [
        await onServer(folder.subject),
        await onServer(closed.subject),
      ];

      return (
        first.get(core.properties.name) === 'Ledger' &&
        first.get(core.properties.description) === 'typed by the person' &&
        second.get(core.properties.name) === 'Closed'
      );
    });
    page.disconnect(false);
  }, 60_000);
});
