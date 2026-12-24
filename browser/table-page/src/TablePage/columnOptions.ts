import {
  core,
  getEffectiveConstraint,
  setClassConstraint,
  taskSchema,
  type Resource,
  type Store,
} from '@tomic/react';
import { createTag } from '@tomic/resource-ui/components/Tag/createTag';
import { updateOptionOverride } from '@tomic/resource-ui/components/Tag/optionOverrides';
import { isOwnTerm } from '@tomic/resource-ui/helpers/isOwnTerm';
import { isContentAddressed } from '@tomic/resource-ui/helpers/propertyIdentity';
import { serially } from '@tomic/resource-ui/helpers/serially';
import { clearTaskRole } from './Kanban/useTaskWorkflow.js';
import { readRowDefaults, setRowDefault } from './rowDefaults.js';
import { allTableRows } from './Timer/stopAllRunning.js';
import { optionSubjects } from './useColumnConstraint.js';

const ROW_BATCH = 100;

/** The options of a column, in order, as they are right now. */
export function readColumnOptions(
  store: Store,
  tableClass: Resource,
  property: string,
): string[] {
  return optionSubjects(
    getEffectiveConstraint(store, [tableClass.subject], property),
  );
}

/**
 * Changes the options of a column and saves. They live on the table's own row
 * class, so this works for a shared property too. `edit` gets the list as it is
 * when its turn comes: several changes in a row each build on the one before.
 */
export async function editColumnOptions(
  store: Store,
  tableClass: Resource,
  property: string,
  edit: (options: string[]) => string[],
): Promise<void> {
  await serially(tableClass.stable, async () => {
    const next = edit(readColumnOptions(store, tableClass, property));

    await setClassConstraint(tableClass, property, {
      enum: next.length > 0 ? next : undefined,
    });
    await tableClass.save();

    // A legacy property keeps its own list in step, for readers that predate
    // the class map. A content-addressed one is immutable, and a shared one is
    // not ours to change.
    if (isContentAddressed(property)) return;

    const legacy = await store.getResource(property);

    if (await isOwnTerm(store, legacy)) {
      await legacy.set(core.properties.allowsOnly, next, false);
      await legacy.save();
    }
  });
}

/** `options` with `option` moved `step` places, as far as the list goes. */
export function moveOption(
  options: string[],
  option: string,
  step: number,
): string[] {
  const from = options.indexOf(option);

  if (from === -1) return options;

  const rest = options.filter(other => other !== option);
  rest.splice(Math.max(0, from + step), 0, option);

  return rest;
}

/** `options` with `added` right after `after`, or at the end. */
export function insertOption(
  options: string[],
  added: string,
  after?: string,
): string[] {
  const index = after === undefined ? -1 : options.indexOf(after);

  return index === -1
    ? [...options, added]
    : [...options.slice(0, index + 1), added, ...options.slice(index + 1)];
}

/**
 * Where a new option of a column belongs: under the property when that is the
 * user's own, else under the table's row class.
 */
export async function optionParent(
  store: Store,
  tableClass: Resource,
  property: string,
): Promise<string> {
  const own = await store
    .getResource(property)
    .then(term => isOwnTerm(store, term))
    .catch(() => false);

  return own ? property : tableClass.subject;
}

/** Creates an option for a column, after another one. Returns its subject. */
export async function addColumnOption(
  store: Store,
  tableClass: Resource,
  property: string,
  name: string,
  after?: string,
): Promise<string> {
  const tag = await createTag(
    store,
    await optionParent(store, tableClass, property),
    name,
  );
  await tag.save();
  await editColumnOptions(store, tableClass, property, options =>
    insertOption(options, tag.subject, after),
  );

  return tag.subject;
}

/**
 * Whether an option has to stay. Completing, reopening and timing a task write
 * the shared Todo, Doing and Done, also when a table no longer lists them.
 */
export function isFixedOption(property: string, option: string): boolean {
  const { Todo, Doing, Done } = taskSchema.tags;

  return (
    property === taskSchema.properties.status &&
    [Todo, Doing, Done].some(fixed => fixed === option)
  );
}

/** The column an option belongs to. */
export interface OptionTarget {
  table: Resource;
  tableClass: Resource;
  property: string;
  option: string;
}

const optionsOf = (row: Resource, property: string): string[] =>
  [row.get(property) ?? []].flat() as string[];

/** Every row that has the option, also the ones a filter hides. */
async function rowsWithOption(
  store: Store,
  { table, property, option }: OptionTarget,
): Promise<Resource[]> {
  const subjects = await allTableRows(store, table.subject);
  const found: Resource[] = [];

  for (let i = 0; i < subjects.length; i += ROW_BATCH) {
    const rows = await Promise.all(
      subjects.slice(i, i + ROW_BATCH).map(row => store.getResource(row)),
    );
    found.push(
      ...rows.filter(row => optionsOf(row, property).includes(option)),
    );
  }

  return found;
}

/** Whether the tag goes too: it is the user's own and no other class has it. */
async function deletesTag(
  store: Store,
  { tableClass, option }: OptionTarget,
): Promise<boolean> {
  const usedElsewhere = store.clientSideQuery(
    resource =>
      resource.subject !== tableClass.subject &&
      resource.hasClasses(core.classes.class) &&
      JSON.stringify(resource.get(core.properties.constraints) ?? '').includes(
        JSON.stringify(option),
      ),
  );

  return (
    usedElsewhere.length === 0 &&
    isOwnTerm(store, await store.getResource(option))
  );
}

/** What {@link deleteColumnOption} would do, to say so before it happens. */
export async function previewOptionDeletion(
  store: Store,
  target: OptionTarget,
): Promise<{ rows: number; tagDeleted: boolean }> {
  return {
    rows: (await rowsWithOption(store, target)).length,
    tagDeleted: await deletesTag(store, target),
  };
}

/**
 * Takes an option out of a column. Rows that have it are cleared first and the
 * tag itself goes last, so a failure halfway never leaves a row pointing at
 * something that is gone: at worst the column stays, to be deleted again.
 */
export async function deleteColumnOption(
  store: Store,
  target: OptionTarget,
): Promise<void> {
  const { table, tableClass, property, option } = target;
  const without = (options: string[]) =>
    options.filter(other => other !== option);

  for (const row of await rowsWithOption(store, target)) {
    // Not an edit of the task: losing a label neither reopens nor reschedules.
    await row.set(
      property,
      without(optionsOf(row, property)),
      true,
      undefined,
      false,
    );
    await row.save();
  }

  const startsWith = readRowDefaults(table)[property];

  if (Array.isArray(startsWith) && startsWith.includes(option)) {
    const next = without(startsWith as string[]);
    await setRowDefault(table, property, next.length > 0 ? next : undefined);
  }

  await clearTaskRole(table, property, option);

  // Asked before the tag leaves the list, while everything is still loaded.
  const tagDeleted = await deletesTag(store, target);

  await editColumnOptions(store, tableClass, property, without);
  await updateOptionOverride(tableClass, option, undefined);

  if (tagDeleted) {
    await (await store.getResource(option)).destroy();
  }
}
