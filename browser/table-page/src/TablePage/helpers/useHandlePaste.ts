import {
  Datatype,
  Resource,
  useStore,
  Collection,
  commits,
  getEffectiveConstraint,
  type JSONValue,
} from '@tomic/react';
import { useCallback } from 'react';
import toast from 'react-hot-toast';
import { plural } from '@tomic/resource-ui/helpers/plural';
import { CellPasteData } from '@tomic/resource-ui/chunks/TableEditor/index';
import { resolvePasteValue } from '../dataTypeMaps.js';
import { rangeProblem } from '../useColumnConstraint.js';
import { resolveSelectPaste } from './resolveSelectPaste.js';
import { hasRequiredValues } from '../draftRow.js';
import { withRowDefaults } from '../rowDefaults.js';
import { writtenProperty } from './writtenProperty.js';
import type { TableColumn } from '../useTableColumns.js';
import { useSettings } from '@tomic/resource-ui/ResourceUIHost';
import {
  HistoryItemBatch,
  createResourceCreatedHistoryItem,
  createValueChangedHistoryItem,
} from './useTableHistory.js';

export function useHandlePaste(
  table: Resource,
  collection: Collection,
  tableClass: Resource,
  invalidateCollection: () => void,
  addHistoryItemBatchToStack: (historyItemBatch: HistoryItemBatch) => void,
  getFilterValues: () => Record<string, JSONValue>,
) {
  const store = useStore();
  const { contentLanguage } = useSettings();

  return useCallback(
    async (pasteData: CellPasteData<TableColumn>[]) => {
      const historyItemBatch: HistoryItemBatch = [];

      const resourceMemos = new Map<number, Resource>();
      let shouldInvalidate = false;
      let outsideRange = 0;

      for (const cell of pasteData) {
        // One cell that cannot be written must not abort the rest of the paste.
        try {
          let row = resourceMemos.get(cell.index[0]);

          if (!row) {
            let rowSubject: string | undefined;

            try {
              rowSubject = await collection.getMemberWithIndex(cell.index[0]);
            } catch (e) {
              // ignore
            }

            if (rowSubject) {
              row = await store.getResource(rowSubject);
            } else {
              // Row does not exist yet, create it
              shouldInvalidate = true;

              row = await store.newResource({
                isA: tableClass.subject,
                parent: table.subject,
                deferGenesis: true,
                propVals: withRowDefaults(table, {
                  ...getFilterValues(),
                  [commits.properties.createdAt]: Date.now(),
                }),
              });

              historyItemBatch.push(createResourceCreatedHistoryItem(row));
            }

            // Before any cell is written: a cell that fails or is left out must
            // not make the next cell of this row create a second row.
            resourceMemos.set(cell.index[0], row);
          }

          const { property, languageTag } = cell.index[1];

          // Nothing to paste into a virtual column (a duration, a row action).
          if (!property) {
            continue;
          }

          const target = writtenProperty(row, property);
          if (!target) continue;

          historyItemBatch.push(createValueChangedHistoryItem(row, target));

          if (property.datatype === Datatype.LOCALIZEDTEXT) {
            // Paste replaces one language and keeps the rest of the map — the
            // split column's language, or the app's content language.
            const existing = row.get(property.subject);
            const map =
              existing &&
              typeof existing === 'object' &&
              !Array.isArray(existing)
                ? (existing as Record<string, string>)
                : {};
            await row.set(property.subject, {
              ...map,
              [languageTag ?? contentLanguage]: cell.data,
            });
          } else {
            const paste =
              (await resolveSelectPaste(
                store,
                tableClass.subject,
                property,
                cell.data,
              )) ?? resolvePasteValue(cell.data, property.datatype);

            // `set` throws for undefined: clear an empty cell, leave alone
            // text this column's type cannot read.
            if (paste.action === 'set') {
              const problem = rangeProblem(
                getEffectiveConstraint(
                  store,
                  [tableClass.subject],
                  property.subject,
                ),
                paste.value,
              );

              if (problem) {
                outsideRange++;
                continue;
              }

              await row.set(target, paste.value);
            } else if (paste.action === 'clear') {
              row.remove(target);
            }
          }

          // The first save has to hold every required value, or the server
          // refuses the row. The next cells may still bring them.
          if (!row.new || hasRequiredValues(row, store)) {
            await row.save({ localFirst: true });
          }
        } catch (e) {
          console.warn('[paste] Could not paste into cell', cell.index, e);
        }
      }

      if (outsideRange > 0) {
        toast.error(
          plural(outsideRange, [
            '# value is outside the range of its column and was left out.',
            '# values are outside the range of their column and were left out.',
          ]),
        );
      }

      const incomplete = [...resourceMemos.values()].filter(
        row => row.new && !hasRequiredValues(row, store),
      );

      if (incomplete.length > 0) {
        toast.error(
          plural(incomplete.length, [
            '# row misses a required value and was left out.',
            '# rows miss a required value and were left out.',
          ]),
        );
      }

      addHistoryItemBatchToStack(historyItemBatch);

      if (shouldInvalidate) {
        invalidateCollection();
      }
    },
    [
      collection,
      invalidateCollection,
      store,
      contentLanguage,
      tableClass,
      getFilterValues,
    ],
  );
}
