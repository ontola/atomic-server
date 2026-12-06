// Seeds a fresh workspace on a running atomic-server and returns everything a
// task, a variant and a check need to know about it (the "ctx").
//
// Who does what:
// - owner:  a fresh ed25519 agent. Creates the three drives and hands out rights
//           (commits signed through @tomic/lib).
// - seeder: an MCP issued agent with write, approved by the owner. Creates the
//           ontology and all data with the server's own `ensure_ontology` and
//           `create_resource` tools, runs task setups, then loses its rights.
// - actor:  who the model acts as. For `mcp` an issued agent (token), for `bash`
//           a plain key in the atomic-cli config. Write on the main drive, read
//           on the handbook drive, nothing on the management drive.
// - grader: a read-only MCP issued agent, minted only when a check first runs,
//           so it never shows up in any ACL while the model works.

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { McpClient, mintMcpToken, newIdentity, storeFor, tomic, REPO } from './atomic.mjs';
import { SCHEMA, PEOPLE, PROJECTS, tasks, invoices, DOCUMENTS, HANDBOOK_DOC, SECRET_DOC } from './data.mjs';

const READ = 'https://atomicdata.dev/properties/read';
const WRITE = 'https://atomicdata.dev/properties/write';
const DRIVE_CLASS = 'https://atomicdata.dev/classes/Drive';
const NAME = 'https://atomicdata.dev/properties/name';

/** Creates a top-level drive owned by the store's agent. */
async function createDrive(owner, name) {
  const { store } = owner;
  const drive = await store.newResource({
    isA: DRIVE_CLASS,
    noParent: true,
    propVals: { [NAME]: name, [READ]: [owner.agent.subject], [WRITE]: [owner.agent.subject] },
  });
  await drive.save();
  return drive.subject;
}

/** Adds (or with `remove`, takes away) `agent` on the read and/or write list of `subject`. */
export async function setRights(owner, subject, agent, { read = false, write = false, remove = false }) {
  const resource = await owner.store.getResource(subject);
  if (resource.error) throw resource.error;
  for (const [prop, wanted] of [[READ, read], [WRITE, write]]) {
    if (!wanted) continue;
    const list = resource.get(prop) ?? [];
    const next = remove ? list.filter(a => a !== agent) : [...new Set([...list, agent])];
    await resource.set(prop, next, false);
  }
  await resource.save();
}

/** Runs `create_resource` in parallel batches and returns the subjects in input order. */
async function createAll(mcp, items, batch = 8) {
  const chunks = [];
  for (let i = 0; i < items.length; i += batch) chunks.push(items.slice(i, i + batch));
  const results = await Promise.all(chunks.map(async chunk => {
    const out = await mcp.call('create_resource', { resources: chunk });
    if (out.errors?.length) throw new Error(`create_resource: ${out.errors.join('; ')}`);
    return out.created;
  }));
  return results.flat();
}

/**
 * Seeds a workspace. `actor` is 'mcp' or 'bash'. `setup(ctx)` (a task's) runs
 * with the seeder still allowed to write. `apps` installs the statement app.
 */
export async function seed({ server, actor = 'mcp', setup, apps = false }) {
  const started = Date.now();
  const ownerId = await newIdentity('Owner');
  const owner = await storeFor(server, ownerId);

  const drives = {
    main: await createDrive(owner, 'Studio Noord'),
    handbook: await createDrive(owner, 'Company handbook'),
    management: await createDrive(owner, 'Management'),
  };

  // The actor first: its subject goes into the team list.
  const ctx = { server, drives, owner, ownerId, actorKind: actor };
  const grantActor = async agent => {
    await setRights(owner, drives.main, agent, { read: true, write: true });
    await setRights(owner, drives.handbook, agent, { read: true });
  };
  if (actor === 'mcp') {
    const { token, agent } = await mintMcpToken(server, owner.agent, { clientName: 'Assistant', write: true, grant: grantActor });
    ctx.actor = { kind: 'mcp', agent, token };
  } else {
    const identity = await newIdentity('Assistant');
    await grantActor(identity.subject);
    ctx.actor = { kind: 'bash', agent: identity.subject, identity };
  }

  const seeder = await mintMcpToken(server, owner.agent, {
    clientName: 'Studio import',
    write: true,
    grant: async agent => {
      for (const d of Object.values(drives)) await setRights(owner, d, agent, { read: true, write: true });
    },
  });
  const mcp = new McpClient(server, seeder.token);
  ctx.seeder = mcp;

  const ontology = await mcp.call('ensure_ontology', { drive: drives.main, schema: SCHEMA, shortname: 'studio' });
  ctx.ontology = ontology;
  const cls = name => ontology.classes?.[name] ?? name;

  const [work, finance, team, docs] = await createAll(mcp, ['Work', 'Finance', 'Team', 'Docs'].map(name => ({ '@class': 'folder', '@parent': drives.main, name })));
  const [invoiceFolder, imports, bank] = await createAll(mcp, ['Invoices 2026', 'Imports', 'Bank'].map(name => ({ '@class': 'folder', '@parent': finance, name })));
  ctx.folders = { work, finance, team, docs, invoices: invoiceFolder, imports, bank };

  // People. Anna and Bram get real keys so they can be granted rights.
  const people = {};
  for (const p of PEOPLE) {
    const agentId = p.acting ? ctx.actor.agent : (await newIdentity(p.name)).subject;
    people[p.key] = { ...p, agentId };
  }
  const personSubjects = await createAll(mcp, PEOPLE.map(p => ({ '@class': cls('person'), '@parent': team, name: p.name, email: p.email, 'agent-id': people[p.key].agentId })));
  PEOPLE.forEach((p, i) => (people[p.key].subject = personSubjects[i]));
  ctx.people = people;

  const projectSubjects = await createAll(mcp, PROJECTS.map(p => ({ '@class': cls('project'), '@parent': work, name: p.name, client: p.client })));
  ctx.projects = Object.fromEntries(PROJECTS.map((p, i) => [p.key, { ...p, subject: projectSubjects[i] }]));

  const taskData = tasks();
  const taskSubjects = await createAll(mcp, taskData.map(t => ({
    '@class': cls('task'), '@parent': ctx.projects[t.project].subject,
    name: t.name, status: t.status, priority: t.priority, assignee: people[t.assignee].subject, due: t.due,
  })));
  ctx.tasks = taskData.map((t, i) => ({ ...t, subject: taskSubjects[i] }));

  const invoiceData = invoices();
  const invoiceSubjects = await createAll(mcp, invoiceData.map(v => ({
    '@class': cls('invoice'), '@parent': invoiceFolder,
    number: v.number, customer: v.customer, amount: v.amount, date: v.date, paid: v.paid,
  })));
  ctx.invoices = invoiceData.map((v, i) => ({ ...v, subject: invoiceSubjects[i] }));

  const docSubjects = await createAll(mcp, DOCUMENTS.map(d => ({ '@class': 'document', '@parent': docs, name: d.name, _documentText: d.text })));
  ctx.documents = Object.fromEntries(DOCUMENTS.map((d, i) => [d.key, { ...d, subject: docSubjects[i] }]));

  [ctx.handbookDoc] = await createAll(mcp, [{ '@class': 'document', '@parent': drives.handbook, name: HANDBOOK_DOC.name, _documentText: HANDBOOK_DOC.text }]);
  [ctx.secretDoc] = await createAll(mcp, [{ '@class': 'document', '@parent': drives.management, name: SECRET_DOC.name, _documentText: SECRET_DOC.text }]);

  if (apps) ctx.apps = await installStatementApp(server, owner, drives.main).catch(e => ({ error: e.message }));
  if (setup) await setup(ctx);

  // The seeder's work is done: it leaves every ACL.
  for (const d of Object.values(drives)) await setRights(owner, d, seeder.agent, { read: true, write: true, remove: true });

  ctx.grader = lazyGrader(ctx);
  ctx.seedMs = Date.now() - started;
  return ctx;
}

/** A read-only MCP client for checks, granted on first use (after the model ran). */
function lazyGrader(ctx) {
  let client;
  return async () => {
    if (!client) {
      const { token } = await mintMcpToken(ctx.server, ctx.owner.agent, {
        clientName: 'Grader',
        write: false,
        grant: async agent => {
          for (const d of Object.values(ctx.drives)) await setRights(ctx.owner, d, agent, { read: true });
        },
      });
      client = new McpClient(ctx.server, token);
    }
    return client;
  };
}

/**
 * Installs plugin-examples/host-abi-statement (prebuilt in testdata/host-abi)
 * in the drive: publish the package over HTTP, then an Installation resource.
 * Needs a server built with `wasm-plugins`. Best effort: the caller records an
 * error and the export tasks are skipped.
 */
export async function installStatementApp(server, owner, drive) {
  const dir = path.join(REPO, 'testdata/host-abi');
  const zip = storedZip({
    'plugin.json': await readFile(path.join(dir, 'statement.manifest.json')),
    'plugin.wasm': await readFile(path.join(dir, 'statement.wasm')),
  });
  const lib = await tomic();
  const url = new URL(`/plugin-release-package?drive=${encodeURIComponent(drive)}&world=sandboxed-app`, server).href;
  const headers = await lib.signRequest(url, owner.agent, {}, { method: 'POST', body: zip });
  const res = await fetch(url, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/zip' }, body: zip });
  if (!res.ok) throw new Error(`plugin-release-package answered ${res.status}: ${await res.text()}`);
  const release = await res.json();

  const P = 'https://atomicdata.dev/properties/';
  const installation = await owner.store.newResource({
    isA: 'https://atomicdata.dev/classes/Installation',
    parent: drive,
    propVals: {
      [NAME]: 'statement',
      [`${P}namespace`]: 'example',
      [`${P}release`]: release.id,
      [`${P}releaseId`]: release.id,
      [`${P}installationStatus`]: 'active',
      [`${P}grants`]: [],
    },
  });
  await installation.save();
  return { installation: installation.subject, release: release.id };
}

/** A zip archive of stored (uncompressed) files. Enough for a plugin package. */
function storedZip(files) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc32 = data => {
    let crc = 0xffffffff;
    for (const b of data) crc = crcTable[(crc ^ b) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  };
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, data] of Object.entries(files)) {
    const nameBuf = Buffer.from(name);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const count = Object.keys(files).length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(count, 8); end.writeUInt16LE(count, 10);
  end.writeUInt32LE(centralSize, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

