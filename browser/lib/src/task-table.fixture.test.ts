import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { Agent } from './agent.js';
import { decodeB64, encodeB64 } from './base64.js';
import { JSCryptoProvider } from './CryptoProvider.js';
import { core } from './ontologies/core.js';
import { dataBrowser } from './ontologies/dataBrowser.js';
import { slotId } from './slot.js';
import { setSlotMinting } from './slot-ensure.js';
import { Store } from './store.js';
import { ensureTaskTable } from './task-table.js';

const fixture = (name: string) =>
  fileURLToPath(
    new URL(`../../../lib/tests/fixtures/${name}`, import.meta.url),
  );

/** The key of the fixtures' maker: no secret has to be stored in them. */
const KEY = encodeB64(new Uint8Array(32).fill(7));

interface Made {
  drive: string;
  row: string;
  updates: Record<string, string>;
}

afterEach(() => setSlotMinting(false));

/**
 * `task-table-by-rust.json` is the first task table of a drive as
 * `lib/src/host/standard_slot_tests.rs` made it; that test merges
 * `task-table-by-ts.json`, which this one wrote (`UPDATE_FIXTURES=1`).
 */
it('merges the task table that a native device made', async () => {
  const theirs: Made = JSON.parse(
    readFileSync(fixture('task-table-by-rust.json'), 'utf8'),
  );
  const { drive } = theirs;
  setSlotMinting(true);
  const crypto = new JSCryptoProvider(KEY);
  const store = new Store({
    agent: new Agent(crypto, `atomic:agent:${await crypto.getPublicKey()}`),
    inMemory: true,
  });
  store.injectFetch(async () => {
    throw new Error('test: no network');
  });
  store.registerUnhostedDrive(drive);
  const receive = (subject: string) =>
    store.applyIncoming({
      subject,
      loroBytes: decodeB64(theirs.updates[subject]),
      source: 'peer-sync',
    });
  receive(drive);

  const { table, rowClass, complete } = (await ensureTaskTable(store, drive))!;
  await complete;
  const row = await store.newResource({
    parent: table,
    isA: rowClass,
    propVals: { [core.properties.name]: 'from TypeScript' },
  });
  await row.save();

  const under = (parent: string, cls: string) =>
    [...store.resources.values()]
      .filter(
        r => r.get(core.properties.parent) === parent && r.hasClasses(cls),
      )
      .map(r => r.subject)
      .sort();

  const byTs = fixture('task-table-by-ts.json');

  if (process.env.UPDATE_FIXTURES || !existsSync(byTs)) {
    const { view } = dataBrowser.classes;
    const subjects = [table, rowClass, ...under(table, view), row.subject];
    const updates = Object.fromEntries(
      subjects.map(subject => [
        subject,
        encodeB64(
          store.resources
            .get(subject)!
            .getLoroDoc()!
            .export({ mode: 'update' }),
        ),
      ]),
    );
    writeFileSync(
      byTs,
      `${JSON.stringify({ drive, row: row.subject, updates }, undefined, 2)}\n`,
    );
  }

  Object.keys(theirs.updates).forEach(receive);

  expect(under(drive, dataBrowser.classes.table)).toEqual([
    slotId(drive, 'tasks'),
  ]);
  expect(under(table, rowClass)).toEqual([row.subject, theirs.row].sort());
  expect(under(table, core.classes.class)).toEqual([rowClass]);
  const views = (await store.getResource(table)).getSubjects(
    dataBrowser.properties.tableViews,
  );
  expect(views).toHaveLength(4);
  expect(under(table, dataBrowser.classes.view)).toEqual([...views].sort());
  const cls = await store.getResource(rowClass);
  expect(cls.getSubjects(core.properties.recommends)).toHaveLength(5);
  const mine = await store.getResource(slotId(table, 'view/mine'));
  expect(mine.get(dataBrowser.properties.viewFilters)).toHaveLength(1);
});
