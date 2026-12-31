import {
  CollectionBuilder,
  core,
  type AtomicValue,
  type Resource,
  type Store,
} from '@tomic/react';
import { findOwningDrive } from '@tomic/resource-ui/helpers/owningDrive';

/** What it takes to bring a deleted row back. */
export interface DeletedRow {
  subject: string;
  /** The drive whose Trash the row is in. Without it the row was destroyed. */
  trashedIn?: string;
  /** The values of a destroyed row. */
  propVals: [string, AtomicValue][];
}

/**
 * The drive whose Trash takes the rows of a table, or undefined for someone
 * who may not write there, such as a person with rights on this table only.
 */
export async function findTrashDrive(
  store: Store,
  tableOrRow: string,
): Promise<string | undefined> {
  const drive = await findOwningDrive(store, tableOrRow);
  if (!drive) return undefined;

  const [allowed] = await (
    await store.getResource(drive)
  ).canWrite(store.getAgent()?.subject);

  return allowed ? drive : undefined;
}

/** The row holds more than its values, and there is no Trash to keep it in. */
export class RowNotEmptyError extends Error {
  public constructor(public readonly row: Resource) {
    super(rowNotEmptyMessage());
  }
}

function rowNotEmptyMessage(): string {
  return 'This row has items below it, such as subtasks, and you have no access to the Trash of this drive.';
}

/**
 * Moves a saved row to the Trash with everything below it. Without a Trash to
 * use, a row with nothing below it is destroyed: its values are enough to
 * bring it back. A row that has more throws a {@link RowNotEmptyError}.
 *
 * Throws when the row was not deleted, and leaves it where it was. Resolves to
 * undefined when it was in the Trash already.
 */
export async function deleteRow(
  store: Store,
  row: Resource,
  trashDrive: string | undefined,
): Promise<DeletedRow | undefined> {
  const { subject } = row;

  if (trashDrive) {
    try {
      const moved = await store.trash(subject, trashDrive);

      return moved
        ? { subject, trashedIn: trashDrive, propVals: [] }
        : undefined;
    } catch (error) {
      // A refused move is already made in this tab.
      if (store.isTrashed(subject, trashDrive)) {
        await store.restore(subject, trashDrive).catch(() => undefined);
      }

      throw error;
    }
  }

  // An answer that did not come is not "nothing below it", so it must throw.
  const below = new CollectionBuilder(store)
    .setProperty(core.properties.parent)
    .setValue(subject)
    .setPageSize(1)
    .setPreferServer(true)
    .build({ throwOnError: true });
  await below.waitForReady();

  if (below.totalMembers > 0) throw new RowNotEmptyError(row);

  const propVals = row.getEntries();
  await row.destroy();

  return { subject, propVals };
}
