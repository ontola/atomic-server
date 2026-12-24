// @wc-ignore-file
import type { JSONValue } from '@tomic/react';
import type { DashboardBlockSpec } from '@tomic/table-page/DashboardPage/createDashboardFromSpec';
import type {
  TableColumnSpec,
  TableSpec,
} from '@tomic/table-page/TablePage/createTableFromSpec';
import { tableTemplate } from '@tomic/table-page/TablePage/tableTemplates';
import type { FormSpec } from '../FormBuilder/createFormFromSpec';

/**
 * A starter: the parts an empty drive is filled with, each made by the ordinary
 * builder for that kind of thing. `chunks/Templates/README.md` has an example of
 * every kind of part.
 *
 * Write a starter as a function that returns this, so its words are in the
 * language the app is in when it is used. Text starts with a capital and is
 * translated; everything a part refers to is a lowercase key, which is not.
 */
export interface TemplateDefinition {
  id: string;
  title: string;
  description: string;
  icon: string;
  parts: TemplatePart[];
}

/** A column that may link to the rows of another table of the starter. */
export type StarterColumn = TableColumnSpec & {
  /** For a `relation` column: the key of the table part it links to. */
  relatesTo?: string;
};

export type StarterTable = Omit<
  TableSpec,
  'name' | 'rowName' | 'rows' | 'columns'
> & {
  columns: StarterColumn[];
};

/**
 * A sample row: column key → value, and `name`. `_id` names the row, so a row
 * of a table with a `relatesTo` column can point at it.
 */
export type StarterRow = Record<string, JSONValue>;

interface PartBase {
  /** What other parts call this one. Lowercase. */
  key: string;
  name: string;
}

export type TablePart = PartBase & {
  kind: 'table';
  /** Sample rows. Left out, a `catalogId` table gets that template's own. */
  rows?: StarterRow[];
} & (
    | {
        /** Start from a table template (`tableTemplates`), by id. */
        catalogId: string;
        rowName?: string;
        spec?: undefined;
      }
    | {
        catalogId?: undefined;
        /** What one row is called, e.g. "Client". */
        rowName: string;
        spec: StarterTable;
      }
  );

export type AppPart = PartBase & {
  kind: 'app';
  emoji: string;
  description?: string;
  /** The app's module: import its file with `?raw`. */
  source: string;
  /**
   * The keys of the tables it works with, the one it opens with first. They
   * become the app's children, so it may write them. The app finds each as
   * `(await store.getData()).tables[key]`.
   */
  tables: [string, ...string[]];
};

export type DashboardPart = PartBase & {
  kind: 'dashboard';
  /** `table` and `view` are the keys of a table part and of one of its views. */
  blocks: DashboardBlockSpec[];
};

export type FormPart = PartBase & {
  kind: 'form';
  description?: string;
  /** The key of the table its answers go into. Left out, it makes its own. */
  table?: string;
  pages: FormSpec['pages'];
};

export type TemplatePart =
  | TablePart
  | AppPart
  | DashboardPart
  | FormPart
  | (PartBase & { kind: 'canvas' | 'chatroom' | 'meeting' })
  | (PartBase & {
      kind: 'document';
      /** See `textToBlocks`. `{{key}}` links to the part with that key. */
      text: string;
    });

/** A table part with its catalog entry filled in. */
export type PlannedTable = PartBase & {
  kind: 'table';
  rowName: string;
  spec: StarterTable;
  rows: StarterRow[];
};

export type PlannedPart = Exclude<TemplatePart, TablePart> | PlannedTable;

export interface TemplatePlan {
  title: string;
  parts: PlannedPart[];
}

/** Whether a document may link to it, as `{{key}}`. */
export const LINK = /\{\{([\w/-]+)\}\}/g;

function planTable(part: TablePart): PlannedTable {
  const { key, kind, name } = part;
  if (part.spec)
    return {
      key,
      kind,
      name,
      rowName: part.rowName,
      spec: part.spec,
      rows: part.rows ?? [],
    };

  const source = tableTemplate(part.catalogId);
  if (!source?.spec)
    throw new Error(`Unknown table template: ${part.catalogId}`);

  return {
    key,
    kind,
    name,
    rowName: part.rowName ?? source.rowName,
    spec: source.spec,
    rows: part.rows ?? source.sampleRows ?? [],
  };
}

/**
 * Fills in what a starter takes from the table catalog and checks that every
 * key it uses exists, so a mistake is an error before the first write rather
 * than half a drive.
 */
export function planTemplate(template: TemplateDefinition): TemplatePlan {
  const parts = template.parts.map(part =>
    part.kind === 'table' ? planTable(part) : part,
  );
  const keys = new Set<string>();

  for (const { key } of parts) {
    if (keys.has(key)) throw new Error(`Duplicate template key: ${key}`);
    keys.add(key);
  }

  const tables = new Map(
    parts.flatMap(part => (part.kind === 'table' ? [[part.key, part]] : [])),
  );

  const table = (key: string, user: string): PlannedTable => {
    const found = tables.get(key);
    if (!found) throw new Error(`"${user}" uses an unknown table: ${key}`);

    return found;
  };

  checkTables(tables, table);
  const appOf = new Map<string, string>();

  for (const part of parts) {
    switch (part.kind) {
      case 'app':
        for (const key of part.tables) {
          table(key, part.key);
          if (appOf.has(key))
            throw new Error(`Table "${key}" belongs to more than one app`);
          appOf.set(key, part.key);
        }

        break;

      case 'form':
        if (part.table !== undefined) table(part.table, part.key);
        break;

      case 'dashboard':
        for (const block of part.blocks) {
          if (block.table === undefined) continue;
          const { spec } = table(block.table, part.key);
          if (
            block.view !== undefined &&
            !spec.views?.some(view => view.key === block.view)
          )
            throw new Error(
              `"${part.key}" uses an unknown view of "${block.table}": ${block.view}`,
            );
        }

        break;

      case 'document':
        for (const [, key] of part.text.matchAll(LINK)) {
          if (!keys.has(key))
            throw new Error(`"${part.key}" links to an unknown part: ${key}`);
        }

        break;
      default:
    }
  }

  return { title: template.title, parts };
}

function checkTables(
  tables: ReadonlyMap<string, PlannedTable>,
  table: (key: string, user: string) => PlannedTable,
) {
  const meanings = new Map<string, string>();

  for (const part of tables.values()) {
    const columns = new Map<string, StarterColumn>();

    for (const column of part.spec.columns) {
      if (!column.key)
        throw new Error(`Column "${column.name}" of "${part.key}" has no key`);
      columns.set(column.key, column);

      // Two columns with one key share one property of the drive, so they have
      // to be the same thing. Otherwise the second gets another shortname and
      // an app that looks for the key finds nothing.
      const meaning = JSON.stringify([
        column.name,
        column.type,
        column.propertySubject,
      ]);
      if ((meanings.get(column.key) ?? meaning) !== meaning)
        throw new Error(
          `Column key "${column.key}" of "${part.key}" is something else in another table`,
        );
      meanings.set(column.key, meaning);

      if (column.relatesTo !== undefined) table(column.relatesTo, part.key);
    }

    for (const row of part.rows) {
      for (const [key, value] of Object.entries(row)) {
        if (key === 'name' || key === '_id') continue;
        const column = columns.get(key);
        if (!column)
          throw new Error(
            `A row of "${part.key}" has an unknown column: ${key}`,
          );
        if (
          column.relatesTo !== undefined &&
          !table(column.relatesTo, part.key).rows.some(r => r._id === value)
        )
          throw new Error(
            `A row of "${part.key}" links to an unknown row of "${column.relatesTo}": ${value}`,
          );
      }
    }

    checkRelationOrder(part, table, []);
  }
}

/** A table is made after the ones it links to, so links cannot go in a circle. */
function checkRelationOrder(
  part: PlannedTable,
  table: (key: string, user: string) => PlannedTable,
  path: string[],
) {
  if (path.includes(part.key))
    throw new Error(
      `Tables link in a circle: ${[...path, part.key].join(' → ')}`,
    );

  for (const { relatesTo } of part.spec.columns) {
    if (relatesTo !== undefined)
      checkRelationOrder(table(relatesTo, part.key), table, [
        ...path,
        part.key,
      ]);
  }
}
