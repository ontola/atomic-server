import { Collection, core, type JSONValue, type Store } from '@tomic/react';
import { readInstant } from '../derivedColumns.js';
import { loadedOwningDrive } from '@tomic/resource-ui/helpers/owningDrive';

/**
 * Every row of a table, whatever the view filters out. Queried on demand: the
 * view's own collection leaves out the rows its filters hide, and a running
 * entry can be one of them.
 */
export async function allTableRows(
  store: Store,
  tableSubject: string,
): Promise<string[]> {
  const table = await store.getResource(tableSubject);
  const rows = new Collection(
    store,
    tableSubject.startsWith('http')
      ? new URL(tableSubject).origin
      : store.getServerUrl(),
    {
      property: core.properties.parent,
      value: tableSubject,
      drive: loadedOwningDrive(store, table),
      page_size: '100',
      include_nested: false,
    },
    true,
  );
  await rows.refresh();

  return rows.getAllMembers();
}

/** Stops every entry of the table that is running, except `except`. */
export async function stopAllRunning(
  store: Store,
  tableSubject: string,
  startProp: string,
  endProp: string,
  except?: string,
): Promise<void> {
  const members = (await allTableRows(store, tableSubject)).filter(
    subject => subject !== except,
  );
  const stamp = Date.now();

  // Awaited: a row the view hides may not be loaded, and reads as empty until
  // it is. In batches: one by one, a long log delays the new entry noticeably.
  for (let i = 0; i < members.length; i += 100) {
    const rows = await Promise.all(
      members.slice(i, i + 100).map(subject => store.getResource(subject)),
    );

    for (const row of rows) {
      const values = {
        [startProp]: row.get(startProp) as JSONValue | undefined,
        [endProp]: row.get(endProp) as JSONValue | undefined,
      };

      if (
        readInstant(values, startProp) !== undefined &&
        readInstant(values, endProp) === undefined
      ) {
        await row.set(endProp, stamp, false);
        await row.save();
      }
    }
  }
}
