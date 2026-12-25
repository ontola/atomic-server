import {
  commits,
  core,
  useStore,
  type JSONValue,
  type Resource,
} from '@tomic/react';
import { useCallback } from 'react';
import { withTableRowDefaults } from '../rowDefaults.js';

/** Creates a named row; see {@link useCreateRow}. */
export type CreateRow = (
  name: string,
  extra?: Record<string, JSONValue | null>,
) => Promise<Resource>;

/**
 * Creates a named row of the table's class, as a child of the table.
 * `createdAt` is set because a row without it does not appear in the table.
 * `extra` presets further properties (a board column's status, say). Under it
 * go `getFilterValues`, what the view filters on, and under those the table's
 * row defaults. A `null` in `extra` leaves that property unset whatever lies
 * under it, which is what the board's "No status" lane needs.
 */
export function useCreateRow(
  tableSubject: string,
  tableClass: Resource,
  getFilterValues: () => Record<string, JSONValue>,
): CreateRow {
  const store = useStore();

  return useCallback(
    async (name: string, extra: Record<string, JSONValue | null> = {}) => {
      const preset: Record<string, JSONValue> = {};
      const unset: string[] = [];

      for (const [property, value] of Object.entries(extra)) {
        if (value === null) {
          unset.push(property);
        } else {
          preset[property] = value;
        }
      }

      const propVals = await withTableRowDefaults(store, tableSubject, {
        ...getFilterValues(),
        [core.properties.name]: name,
        [commits.properties.createdAt]: Date.now(),
        ...preset,
      });

      for (const property of unset) {
        delete propVals[property];
      }

      const row = await store.newResource({
        parent: tableSubject,
        isA: tableClass.subject,
        propVals,
      });
      await row.save({ localFirst: true });
      store.notifyResourceManuallyCreated(row);

      return row;
    },
    [store, tableSubject, tableClass, getFilterValues],
  );
}
