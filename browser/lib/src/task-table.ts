import { core } from './ontologies/core.js';
import { dataBrowser } from './ontologies/dataBrowser.js';
import type { Resource } from './resource.js';
import { isSlotOrigin, type SlotSeed } from './slot.js';
import { ensureSlot } from './slot-ensure.js';
import { taskTableSeeds } from './standard-slots.js';
import type { Store } from './store.js';
import { taskSchema } from './task-schema.js';

/** Whose tasks the "Assigned to me" view shows: whoever looks at it. */
const ME = 'did:ad:agent:me';

/** Translated names by slot key: `tasks`, `row`, `view/board`, ... */
export type TaskTableNames = Record<string, string>;

export interface TaskTable {
  table: string;
  rowClass: string;
  /** Settles when the views are there too. The table holds rows before that. */
  complete: Promise<void>;
}

/**
 * Find or make the standard task table of `drive`, and make what is still
 * missing of it. Undefined when it is not there and may not be made: while slots
 * are not made yet, and in a drive with an address instead of an Atomic ID.
 */
export async function ensureTaskTable(
  store: Store,
  drive: string,
  names: TaskTableNames = {},
): Promise<TaskTable | undefined> {
  if (!isSlotOrigin(drive)) return undefined;

  const seeds = taskTableSeeds(drive);

  const make = (seed: SlotSeed, more?: (slot: Resource) => Promise<void>) =>
    ensureSlot(store, seed, {
      edit: async slot => {
        const name = names[seed.key];
        if (name && name !== seed.properties[core.properties.name])
          await slot.set(core.properties.name, name);
        await more?.(slot);
      },
    });

  const table = await make(seeds.table);
  if (!table) return undefined;
  const rowClass = await make(seeds.row);
  if (!rowClass) return undefined;

  const makeViews = async () => {
    const resource = await store.getResource(table);
    // One that a person took away stays away.
    const wanted = resource.getSubjects(dataBrowser.properties.tableViews);

    for (const seed of seeds.views) {
      if (!wanted.includes(seed.id) || store.isDestroyed(seed.id)) continue;

      if (seed.key !== 'view/mine') {
        await make(seed);
        continue;
      }

      // A filter is a list, which a seed cannot hold. Without write rights this
      // view would show everything, so it is left for someone who has them.
      if (!(await resource.canWrite(store.getAgent()?.subject))[0]) continue;
      await make(seed, async slot => {
        await slot.set(dataBrowser.properties.viewFilters, [
          {
            property: taskSchema.properties.assignees,
            operator: 'eq',
            value: ME,
          },
        ]);
      });
    }
  };

  return { table, rowClass, complete: makeViews() };
}
