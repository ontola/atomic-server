import { core, dataBrowser, type Resource, type Store } from '@tomic/react';
import {
  readTableColumns,
  resolveView,
  type TableColumnMap,
} from '../TablePage/tableOps.js';
import { parseDerivedColumnSpecs } from '../TablePage/derivedColumns.js';
import {
  defaultSizeFor,
  isBlockKind,
  type BlockKind,
  type BlockPlacement,
} from './dashboardBlocks.js';

/**
 * One block, in the vocabulary an assistant writes: columns and views named
 * rather than subject-referenced, since names are what it reads of a table.
 */
export interface DashboardBlockSpec {
  kind: BlockKind;
  /** The block's heading. */
  title: string;
  /** The table it describes, by subject. Required for every kind but `text`. */
  table?: string;
  /** A view of that table, by name or subject. Its filters scope the block. */
  view?: string;
  /** What to measure: `count`, or a function plus a column name. */
  measure?: {
    function: 'count' | 'sum' | 'avg' | 'min' | 'max';
    /** A stored column's name or shortname, or a computed column's label or id on the view. */
    column?: string;
  };
  /** For charts: which column becomes the buckets, and how coarse they are. */
  chartBy?: {
    column: string;
    bucket?: 'exact' | 'day' | 'month';
  };
  /** For text blocks: the markdown body. */
  text?: string;
  /**
   * For a `create` block: what its button does. Presets reuse the row-action
   * verbs, applied to the row being created, and name their column by name.
   */
  button?: {
    label: string;
    /** A column to type into first, by name. Omit for a press-only button. */
    field?: string;
    placeholder?: string;
    presets?: {
      kind: 'setNow' | 'setValue' | 'toggle' | 'increment';
      column: string;
      value?: string | number;
    }[];
  };
  /** Width in twelfths. Defaults to something sensible for the kind. */
  width?: number;
}

export interface DashboardSpec {
  name: string;
  blocks: DashboardBlockSpec[];
}

type Json = Record<string, unknown>;

export interface CreatedDashboard {
  dashboardSubject: string;
  /** Block title → subject, so a follow-up call can address one. */
  blocks: Record<string, string>;
  /** What was asked for but could not be honoured, per block. */
  warnings: string[];
}

/** Case-insensitive column lookup, the way every other table tool resolves one. */
function columnSubject(map: TableColumnMap, name: string): string | undefined {
  return (
    map.byName[name.toLowerCase()] ??
    map.columns.find(
      column =>
        column.name.toLowerCase() === name.toLowerCase() ||
        column.subject === name,
    )?.subject
  );
}

/**
 * Builds a whole dashboard — the resource, its blocks and their layout — in one
 * call, the way `create_table` builds a table.
 *
 * Names are resolved here rather than by the caller. A block that would have
 * nothing to show fails the call before anything is made: an assistant that was
 * told about an empty block afterwards left it there ("Pick something to
 * measure"). What still works without a detail comes with a warning.
 */
export async function buildDashboardFromSpec(
  store: Store,
  spec: DashboardSpec,
  opts: { parent: string },
): Promise<CreatedDashboard> {
  const warnings: string[] = [];
  /** Why blocks would be empty. */
  const problems: string[] = [];
  const planned: {
    spec: DashboardBlockSpec;
    kind: BlockKind;
    propVals: Json;
  }[] = [];
  const blocks: Record<string, string> = {};
  const subjects: string[] = [];
  const layout: BlockPlacement[] = [];

  // Column maps are per table and a dashboard usually has several blocks over
  // the same one; reading the class once per table keeps this one round of work.
  const columnMaps = new Map<string, TableColumnMap>();

  const columnsOf = async (table: Resource): Promise<TableColumnMap> => {
    const cached = columnMaps.get(table.subject);

    if (cached) {
      return cached;
    }

    const classSubject = table.get(core.properties.classtype) as
      | string
      | undefined;

    if (!classSubject) {
      throw new Error(`${table.subject} is not a table (no row class).`);
    }

    const map = await readTableColumns(
      store,
      await store.getResource(classSubject),
    );
    columnMaps.set(table.subject, map);

    return map;
  };

  for (const blockSpec of spec.blocks) {
    const kind: BlockKind = isBlockKind(blockSpec.kind)
      ? blockSpec.kind
      : 'text';
    const missing = (what: string) =>
      problems.push(`"${blockSpec.title}": ${what}`);
    const propVals: Json = {
      [core.properties.name]: blockSpec.title,
      [dataBrowser.properties.blockKind]: kind,
    };

    if (kind === 'text') {
      if (blockSpec.text) {
        propVals[core.properties.description] = blockSpec.text;
      }
    } else if (!blockSpec.table) {
      missing('needs a `table`.');
    } else {
      const table = await store.getResource(blockSpec.table);

      if (table.error) {
        missing(`could not read table ${blockSpec.table}.`);
      } else {
        propVals[dataBrowser.properties.blockSource] = table.subject;

        const map = await columnsOf(table);
        let view: Resource | undefined;

        if (blockSpec.view) {
          try {
            view = await resolveView(store, table, blockSpec.view);
            propVals[dataBrowser.properties.blockView] = view.subject;
          } catch (error) {
            warnings.push(
              `"${blockSpec.title}": ${(error as Error).message} Showing every row instead.`,
            );
          }
        }

        if (kind === 'stat' || kind === 'chart') {
          const aggregate = resolveMeasure(blockSpec, map, view);

          if (typeof aggregate === 'string') missing(aggregate);
          else propVals[dataBrowser.properties.blockAggregate] = aggregate;
        }

        if (kind === 'create') {
          const button = blockSpec.button;

          if (!button) {
            missing('needs a `button`.');
          } else {
            propVals[dataBrowser.properties.blockQuickAdd] = {
              label: button.label,
              ...(button.field
                ? { field: columnSubject(map, button.field) ?? button.field }
                : {}),
              ...(button.placeholder
                ? { placeholder: button.placeholder }
                : {}),
              presets: (button.presets ?? []).flatMap(preset => {
                const property = columnSubject(map, preset.column);

                if (!property) {
                  warnings.push(
                    `"${blockSpec.title}": no column called "${preset.column}" to preset.`,
                  );

                  return [];
                }

                const column = map.columns.find(c => c.subject === property);
                // A select column's options are Tags; the caller names them.
                const value =
                  map.tags[column?.name.toLowerCase() ?? '']?.[
                    String(preset.value).toLowerCase()
                  ] ?? preset.value;

                return [
                  {
                    kind: preset.kind,
                    property,
                    ...(value === undefined ? {} : { value }),
                  },
                ];
              }),
            };
          }
        }

        if (kind === 'chart' && !blockSpec.chartBy) {
          missing(
            `needs \`chartBy\`, like {"column":${JSON.stringify(map.columns[0]?.name ?? 'name')}}.`,
          );
        } else if (kind === 'chart' && blockSpec.chartBy) {
          const field = columnSubject(map, blockSpec.chartBy.column);

          if (field) {
            propVals[dataBrowser.properties.blockChartSpec] = {
              mark: 'bar',
              field,
              granularity: blockSpec.chartBy.bucket ?? 'exact',
            };
          } else {
            missing(noColumn(blockSpec.chartBy.column, map));
          }
        }
      }
    }

    planned.push({ spec: blockSpec, kind, propVals });
  }

  if (problems.length > 0) {
    throw new Error(
      `No dashboard was made, as some blocks would be empty. ${problems.join(' ')}`,
    );
  }

  const dashboard = await store.newResource({
    parent: opts.parent,
    isA: dataBrowser.classes.dashboard,
    propVals: { [core.properties.name]: spec.name },
  });
  await dashboard.save();

  for (const { spec: blockSpec, kind, propVals } of planned) {
    const created = await store.newResource({
      parent: dashboard.subject,
      isA: dataBrowser.classes.block,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      propVals: propVals as any,
    });
    await created.save();

    blocks[blockSpec.title] = created.subject;
    subjects.push(created.subject);

    // Size only: the grid lays blocks out in `dashboard-blocks` order, wrapping
    // at twelve columns on its own. Computing coordinates here would be writing
    // down what the flow already does — and nothing reads them.
    layout.push({
      subject: created.subject,
      w: Math.max(1, Math.min(12, blockSpec.width ?? defaultSizeFor(kind).w)),
      h: defaultSizeFor(kind).h,
    });
  }

  await dashboard.set(dataBrowser.properties.dashboardBlocks, subjects, false);
  await dashboard.set(
    dataBrowser.properties.dashboardLayout,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    layout as any,
    false,
  );
  await dashboard.save();

  return { dashboardSubject: dashboard.subject, blocks, warnings };
}

const noColumn = (name: string, map: TableColumnMap) =>
  `no column called "${name}". Its columns: ${map.columns.map(column => column.name).join(', ')}.`;

/**
 * "sum of Amount" → an aggregate spec, or what is wrong with it. A computed
 * column is matched by its label on the block's view, because that is the only
 * place it is declared.
 */
function resolveMeasure(
  { measure }: DashboardBlockSpec,
  map: TableColumnMap,
  view: Resource | undefined,
): Record<string, string> | string {
  if (!measure) return 'needs `measure`, like {"function":"count"}.';
  if (measure.function === 'count') return { function: 'count' };
  if (!measure.column)
    // @wc-ignore
    return `${measure.function} needs a column to measure.`;

  const property = columnSubject(map, measure.column);
  if (property) return { function: measure.function, property };

  const wanted = measure.column.toLowerCase();
  const derived = parseDerivedColumnSpecs(
    view?.get(dataBrowser.properties.viewDerivedColumns),
  ).find(
    column => column.id === wanted || column.label.toLowerCase() === wanted,
  );

  return derived
    ? { function: measure.function, derived: derived.id }
    : noColumn(measure.column, map);
}
