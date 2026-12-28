import {
  Resource,
  type Constraint,
  useStore,
  urls,
  useArray,
  Property,
  Datatype,
  core,
  getEffectiveConstraint,
  useValue,
} from '@tomic/react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { reorderArray } from '@tomic/resource-ui/chunks/TableEditor/index';
import { useDeclaredLanguages } from '@tomic/resource-ui/hooks/useDeclaredLanguages';
import type { DerivedColumnSpec } from './derivedColumns.js';
import { inferredConstraint, type InferredColumns } from './missingClass.js';
import type { RowActionSpec } from './rowActions.js';
import { withConstraint } from './useColumnConstraint.js';

/**
 * A column the view renders itself rather than reading off a Property —
 * a computed value (a duration, a days-since) or a row action.
 *
 * This is the seam that keeps view-specific extras out of the table's core:
 * the grid stack (`FancyTable<T>`, `useCellSizes<T>`) never inspects a column
 * beyond its identity, so a virtual column costs the editor nothing. It is
 * also the precursor to configurable derived columns and row actions — see
 * `planning/table-templates-and-mini-apps.md`.
 */
export interface VirtualColumn {
  /** Heading label. */
  label: string;
  /** Default column width in px. Falls back to the table's default. */
  width?: number;
  /** Rendered once per row, in place of a `TableCell`. */
  Cell: React.FC<{ subject: string; rowIndex: number; columnIndex: number }>;
}

/**
 * A rendered grid column. Usually one per property, but a LocalizedText
 * property with split-by-language enabled expands into one column per
 * language tag, and a view may add virtual columns of its own.
 */
export type TableColumn = {
  /** The property this column reads and edits. Absent on virtual columns. */
  property?: Property;
  /** Set when this column shows a single language of a LocalizedText property. */
  languageTag?: string;
  /** Stable identity: the property subject, suffixed with the tag when split. */
  key: string;
  /** Present when this column is computed by the view, not stored on the row. */
  virtual?: VirtualColumn;
  /**
   * Set when this column comes from the View's derived-column configuration,
   * so its heading can offer to edit or remove it. A virtual column without
   * this is the view's own (a timer's Start/Stop button) and isn't editable.
   */
  derived?: DerivedColumnSpec;
  /** Set when this column is a configured row action, for the same reason. */
  rowAction?: RowActionSpec;
};

type UseTableColumnsReturnType = {
  /** The columns shown in the grid: visible, in the view's display order. */
  columns: TableColumn[];
  /** Every property of the table's class (for the column-visibility menu). */
  allColumns: Property[];
  /** The class's current property list has not been resolved into columns yet. */
  columnsLoading: boolean;
  /** Why columns may be missing: the class or a property is still being read,
   *  or could not be. A late arrival is picked up by itself. */
  columnsState: 'loading' | 'failed' | 'ready';
  /** The options of select columns, when the class that listed them is missing:
   *  see `inferColumns`. */
  inferredConstraints: Record<string, Constraint> | undefined;
  /** Reads the class and properties that failed again. */
  retryColumns: () => Promise<void>;
  reorderColumns: (
    sourceIndex: number,
    destinationIndex: number,
  ) => Promise<void>;
  hideColumn: (subject: string) => void;
  showColumn: (subject: string) => void;
};

const NO_COLUMNS: Property[] = [];
const NO_SUBJECTS: string[] = [];

const valueOpts = {
  commit: true,
};

/**
 * Derives the table's columns from the class's `requires` + `recommends`, then
 * layers the active View's `view-columns` on top for per-view ordering and
 * visibility, and expands split LocalizedText properties into one column per
 * declared language. Reorder/hide/show write to the View (via
 * `setViewColumns`), not the class, so they're scoped to the view.
 */
export function useTableColumns(
  tableClass: Resource,
  viewColumns: string[],
  setViewColumns: (columns: string[]) => void,
  splitLanguages: string[],
  /** Used instead of the class while that could not be loaded. */
  inferred?: InferredColumns,
): UseTableColumnsReturnType {
  const store = useStore();
  const declaredLanguages = useDeclaredLanguages();

  const [requiredProps] = useArray(
    tableClass,
    urls.properties.requires,
    valueOpts,
  );
  const [recommendedProps] = useArray(
    tableClass,
    urls.properties.recommends,
    valueOpts,
  );

  // Option lists, linked classes and limits live in the class's `constraints`
  // map. Reload the columns when it changes so they pick the new values up.
  const [classConstraints] = useValue(tableClass, core.properties.constraints);
  const constraintsKey = JSON.stringify(classConstraints ?? null);

  const standIn = tableClass.error ? inferred : undefined;
  const classProps = useMemo(
    () => standIn?.subjects ?? [...requiredProps, ...recommendedProps],
    [standIn, requiredProps, recommendedProps],
  );
  const propsKey = classProps.join('\n');
  const [loaded, setLoaded] = useState<{
    subject: string;
    propsKey: string;
    properties: Property[];
    inferredConstraints?: Record<string, Constraint>;
    failed: string[];
  }>();
  // Bumped when a property that could not be loaded comes in after all.
  const [arrivals, setArrivals] = useState(0);
  const allColumns =
    loaded?.subject === tableClass.subject ? loaded.properties : NO_COLUMNS;

  useEffect(() => {
    const props = classProps;
    let cancelled = false;

    // Settled, not all: `getProperty` throws for a property that will not
    // load and for one missing a datatype, shortname or description, and
    // `Promise.all` let any one of those discard every other column. Nineteen
    // good columns are worth more than the one that broke.
    void Promise.allSettled(props.map(prop => store.getProperty(prop))).then(
      results => {
        if (cancelled) return;

        const failed = results.flatMap((result, index) =>
          result.status === 'rejected'
            ? [{ subject: props[index], reason: String(result.reason) }]
            : [],
        );

        if (failed.length > 0) {
          console.error(
            `[table] ${failed.length} of ${props.length} columns could not be loaded and are missing from this table`,
            failed,
          );
        }

        const inferredConstraints: Record<string, Constraint> = {};

        for (const result of results) {
          if (!standIn || result.status === 'rejected') continue;
          const constraint = inferredConstraint(result.value, standIn);
          if (constraint)
            inferredConstraints[result.value.subject] = constraint;
        }

        setLoaded({
          subject: tableClass.subject,
          propsKey: props.join('\n'),
          failed: failed.map(f => f.subject),
          inferredConstraints: standIn && inferredConstraints,
          properties: results
            .filter(result => result.status === 'fulfilled')
            .map(result =>
              withConstraint(
                result.value,
                inferredConstraints[result.value.subject] ??
                  getEffectiveConstraint(
                    store,
                    [tableClass.subject],
                    result.value.subject,
                  ),
              ),
            ),
        });
      },
    );

    return () => {
      cancelled = true;
    };
  }, [classProps, standIn, store, tableClass, constraintsKey, arrivals]);

  const failed =
    loaded?.subject === tableClass.subject ? loaded.failed : NO_SUBJECTS;

  useEffect(() => {
    const arrived = (resource: Resource) => {
      if (resource.isReady()) setArrivals(n => n + 1);
    };

    for (const subject of failed) store.subscribe(subject, arrived);

    return () => {
      for (const subject of failed) store.unsubscribe(subject, arrived);
    };
  }, [failed, store]);

  const retryColumns = useCallback(async () => {
    const subjects = tableClass.error ? [tableClass.subject] : failed;

    // Still missing is what the table already says.
    await Promise.allSettled(
      subjects.map(subject => store.fetchResourceFromServer(subject)),
    );
  }, [store, tableClass, failed]);

  // Visible, ordered columns: the view's `view-columns` order filtered to
  // properties that still exist on the class. Empty config → all class
  // columns. A split LocalizedText property expands into one column per
  // language tag of the drive's declared language set.
  const columns = useMemo(() => {
    const ordered =
      viewColumns.length === 0
        ? allColumns
        : (() => {
            const bySubject = new Map(allColumns.map(c => [c.subject, c]));

            return viewColumns
              .map(subject => bySubject.get(subject))
              .filter((c): c is Property => c !== undefined);
          })();

    const languageTags = declaredLanguages ?? ['en'];

    return ordered.flatMap((property): TableColumn[] => {
      if (
        property.datatype === Datatype.LOCALIZEDTEXT &&
        splitLanguages.includes(property.subject)
      ) {
        return languageTags.map(tag => ({
          property,
          languageTag: tag,
          key: `${property.subject}#${tag}`,
        }));
      }

      return [{ property, key: property.subject }];
    });
  }, [allColumns, viewColumns, splitLanguages, declaredLanguages]);

  // The visible property subjects in display order (split columns collapse
  // back into their single property) — the unit `view-columns` stores.
  const visibleSubjects = useMemo(
    () =>
      Array.from(
        new Set(
          columns
            .map(c => c.property?.subject)
            .filter((s): s is string => s !== undefined),
        ),
      ),
    [columns],
  );

  const reorderColumns = useCallback(
    async (sourceIndex: number, destinationIndex: number): Promise<void> => {
      // The grid hands us rendered-column indexes; translate them to
      // property positions so dragging a split column moves the whole
      // property.
      const source = columns[sourceIndex]?.property?.subject;
      const destination = columns[destinationIndex]?.property?.subject;

      if (
        source === undefined ||
        destination === undefined ||
        source === destination
      ) {
        return;
      }

      const next = reorderArray(
        visibleSubjects,
        visibleSubjects.indexOf(source),
        visibleSubjects.indexOf(destination),
      );
      setViewColumns(next);
    },
    [columns, visibleSubjects, setViewColumns],
  );

  const hideColumn = useCallback(
    (subject: string) => {
      setViewColumns(visibleSubjects.filter(s => s !== subject));
    },
    [visibleSubjects, setViewColumns],
  );

  const showColumn = useCallback(
    (subject: string) => {
      if (visibleSubjects.includes(subject)) {
        return;
      }

      setViewColumns([...visibleSubjects, subject]);
    },
    [visibleSubjects, setViewColumns],
  );

  const columnsLoading =
    loaded?.subject !== tableClass.subject || loaded.propsKey !== propsKey;

  return {
    columns,
    allColumns,
    columnsLoading,
    columnsState:
      tableClass.error || failed.length > 0
        ? 'failed'
        : tableClass.loading || columnsLoading
          ? 'loading'
          : 'ready',
    inferredConstraints:
      loaded?.subject === tableClass.subject
        ? loaded.inferredConstraints
        : undefined,
    retryColumns,
    reorderColumns,
    hideColumn,
    showColumn,
  };
}
