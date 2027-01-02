// @wc-ignore-file
import { CollectionBuilder, core, dataBrowser, type Store } from '@tomic/react';
import {
  addAppTable,
  expandSubject,
  findSchema,
  pluginSchema,
} from '@tomic/lib';
import type { BuildTableResult } from '@tomic/table-page/TablePage/createTableFromSpec';
import { describeTable } from '@tomic/table-page/TablePage/tableOps';
import type { ChatWork } from './chatWork';

/** Where a table went, in words for the model. `built` is left out when a
 *  table of that name was there already. */
interface PlacedTable {
  table: string;
  /** The app it is under. */
  inApp?: string;
  note?: string;
  built?: BuildTableResult;
}

/**
 * Makes a table with `build`, under the parent it belongs to.
 *
 * Without a parent that is the app this chat is making. An app writes
 * freely only under itself: for a table next to it the person is asked first.
 *
 * A table of the same name under the same parent is returned instead of made a
 * second time: a model that lost the start of a long chat, or that saw an
 * error, asks for the same table again.
 */
export async function placeTable(
  store: Store,
  where: { drive: string; name: string; parent?: string; work?: ChatWork },
  build: (parent: string) => Promise<BuildTableResult>,
): Promise<PlacedTable> {
  const { drive, name, work } = where;
  const parent = where.parent ?? (await work?.appForNewTable()) ?? drive;
  const inApp = (await isApp(store, drive, parent)) ? parent : undefined;
  const existing = await findTable(store, drive, parent, name);

  if (existing) {
    const { table, ...description } = await describeTable(store, existing);

    return {
      table,
      inApp,
      note: `There already is a table "${name}" here, so nothing was made and no rows were added. Go on with this one: add what it lacks with add_table_columns. For a different table, use another name.`,
      ...description,
    } as PlacedTable;
  }

  const built = await build(parent);
  const table = built.tableSubject;

  if (!inApp) return { table, built };

  const key = await addAppTable(store, drive, inApp, {
    name,
    table,
    rowClass: built.classSubject,
  });

  return {
    table,
    inApp,
    note: `The table is under the app${where.parent ? '' : ' you are making, as you gave no parent'}. The app's code finds it as \`(await store.getData()).tables['${key}']\`, which is { table, rowClass }.`,
    built,
  };
}

async function findTable(
  store: Store,
  drive: string,
  parent: string,
  name: string,
) {
  const tables = await new CollectionBuilder(store)
    .setProperty(core.properties.parent)
    .setValue(parent)
    .addFilter({
      property: core.properties.isA,
      value: dataBrowser.classes.table,
    })
    .setDrive(drive)
    .setPageSize(100)
    .build()
    .getAllMembers();

  for (const subject of tables) {
    const table = await store.getResource(subject);

    if (table.title.trim().toLowerCase() === name.trim().toLowerCase())
      return table;
  }

  return undefined;
}

async function isApp(store: Store, drive: string, subject: string) {
  const { classes } = await findSchema(store, drive, pluginSchema());

  return (
    !!classes?.app && (await store.getResource(subject)).hasClasses(classes.app)
  );
}

interface AskedColumn {
  name: string;
  type?: string;
  targetClass?: string;
}

/** Whether a column is the name that every row has already, also in Dutch,
 *  French, Spanish or Indonesian. A second one leaves all rows without a title. */
export const isRowName = ({ name, type = 'text' }: AskedColumn): boolean =>
  /^name$/i.test(name.trim()) ||
  (type === 'text' && /^(naam|nom|nombre|nama)$/i.test(name.trim()));

/**
 * A table's columns by name, as its app gets them from `store.getData()`: a
 * model writes code after what it read here. `options` has those of a select.
 */
export function columnsForModel(
  { columns, tags }: Pick<BuildTableResult, 'columns' | 'tags'>,
  /** What it asked for, to say where its name of a row went. */
  asked: AskedColumn[] = [],
): {
  columns: Record<string, string>;
  options?: Record<string, { title: string; subject: string }[]>;
  linksToAnything?: string;
} {
  const options = Object.entries(tags).map(([column, byTitle]) => [
    column,
    Object.entries(byTitle).map(([title, subject]) => ({ title, subject })),
  ]);
  const loose = asked.filter(
    ({ type, targetClass }) => type === 'relation' && !targetClass,
  );

  return {
    columns: {
      name: core.properties.name,
      ...Object.fromEntries(
        asked.filter(isRowName).map(({ name }) => [name, core.properties.name]),
      ),
      ...columns,
    },
    ...(options.length > 0 ? { options: Object.fromEntries(options) } : {}),
    ...(loose.length > 0
      ? {
          linksToAnything: `${loose.map(({ name }) => `"${name}"`).join(', ')} can link to ANYTHING in the drive, as no \`targetClass\` was given. Is it for the rows of one table? Make that table if it is not there, and then in \`sh\`, for each: set <subject of the column> classtype=<class of its rows>`,
        }
      : {}),
  };
}

interface AskedTable<View> {
  columns: (AskedColumn & Record<string, unknown>)[];
  rows?: Record<string, unknown>[];
  views?: View[];
}

/** What is not the name of a column in a view: its own name, and values. */
const NO_COLUMN = ['name', 'label', 'value'];

/** The same table without a second column for the name ({@link isRowName}).
 *  What its rows and views say of that one is of the name. */
export function withRowName<Table extends AskedTable<unknown>>(
  table: Table,
): Table {
  const [only, ...more] = table.columns.filter(isRowName);
  // With more of them, each is something else.
  if (!only || more.length > 0) return table;
  const isName = (text: unknown) =>
    typeof text === 'string' &&
    text.trim().toLowerCase() === only.name.trim().toLowerCase();

  // A row that has both: then it is a column of its own.
  if (
    !/^name$/i.test(only.name.trim()) &&
    table.rows?.some(row => 'name' in row && Object.keys(row).some(isName))
  )
    return table;

  const inView = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(inView)
      : typeof value === 'object' && value !== null
        ? Object.fromEntries(
            Object.entries(value).map(([key, each]) => [
              key,
              NO_COLUMN.includes(key) ? each : inView(each),
            ]),
          )
        : isName(value)
          ? 'name'
          : value;

  return {
    ...table,
    columns: table.columns.filter(column => column !== only),
    ...(table.rows && {
      rows: table.rows.map(row =>
        Object.fromEntries(
          Object.entries(row).map(([key, each]) => [
            isName(key) ? 'name' : key,
            each,
          ]),
        ),
      ),
    }),
    ...(table.views && { views: table.views.map(inView) }),
  };
}

/**
 * The columns with the class that each relation links to as a subject. Also for
 * a model that gave the table instead. Throws when there is no such class: the
 * column would offer no rows at all, and nothing says why.
 */
export async function withTargets<Column extends AskedColumn>(
  store: Store,
  columns: Column[],
): Promise<Column[]> {
  return Promise.all(
    columns.map(async column => {
      if (column.type !== 'relation' || !column.targetClass) return column;
      const subject = expandSubject(column.targetClass);
      // Of a shared ontology, which need not be reachable now.
      if (/^https?:/.test(subject)) return { ...column, targetClass: subject };

      const target = /^(atomic|did):/.test(subject)
        ? await store.getResource(subject)
        : undefined;
      const ofTable = target?.get(core.properties.classtype);
      if (typeof ofTable === 'string')
        return { ...column, targetClass: ofTable };

      if (target?.error)
        throw new Error(
          `The targetClass of column "${column.name}" could not be read: ${target.error.message}. It may be there all the same, so make no second one. Try again.`,
        );

      if (!target?.hasClasses(core.classes.class))
        throw new Error(
          `"${column.targetClass}", the targetClass of column "${column.name}", is not a class. Give the \`class\` that create_table returned for the table it links to. Is that table not there yet? Make it first.`,
        );

      return { ...column, targetClass: subject };
    }),
  );
}
