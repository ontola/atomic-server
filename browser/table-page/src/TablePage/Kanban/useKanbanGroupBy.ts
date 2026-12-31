import {
  Datatype,
  Property,
  Resource,
  dataBrowser,
  useStore,
} from '@tomic/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  createSelectPropertyOnClass,
  DEFAULT_STATUS_TAGS,
} from './createSelectProperty.js';

export type KanbanGroupByStatus = 'resolving' | 'creating' | 'ready';

export interface UseKanbanGroupByResult {
  /** The SelectProperty subject whose tags define the columns (once resolved). */
  groupBy: string | undefined;
  status: KanbanGroupByStatus;
}

/** A select/enum property = resourceArray of Tags. These become kanban columns. */
function isSelectProperty(property: Property): boolean {
  return (
    property.datatype === Datatype.RESOURCEARRAY &&
    property.classType === dataBrowser.classes.tag
  );
}

/**
 * Resolves which property a kanban view groups its cards by.
 *
 * Precedence: an explicitly-configured `view-group-by` wins. Otherwise the
 * first select/enum property already on the class is adopted. If the class has
 * no enum property at all, a "Status" one (Todo/Doing/Done) is created and
 * adopted — the user opted into silent creation. Creation runs once per mount
 * and only for writers. `onCreated` hears about that property and its tags, so
 * the board can make Todo where new rows start.
 */
export function useKanbanGroupBy(
  tableClass: Resource,
  allColumns: Property[],
  viewGroupBy: string | undefined,
  setViewGroupBy: (property: string) => void,
  mayWrite: boolean,
  onCreated?: (
    property: string,
    tagsByName: Record<string, string>,
  ) => Promise<void>,
): UseKanbanGroupByResult {
  const store = useStore();
  // The columns of a missing class are a stand-in: nothing is adopted from them.
  const canWrite = mayWrite && !tableClass.error;
  // Read at creation time rather than listed as an effect dependency: a new
  // callback identity must not re-run the create-once effect.
  const onCreatedRef = useRef(onCreated);

  useEffect(() => {
    onCreatedRef.current = onCreated;
  }, [onCreated]);
  const [creating, setCreating] = useState(false);
  // Guards the create-once side effect against React re-runs / double-invoke.
  const creationStartedRef = useRef(false);

  // The View's `view-group-by` slot is shared with the calendar view (which
  // stores a date property there), so a stored value is only trusted when it
  // actually is a select property — a view whose kind was switched
  // calendar ↔ kanban self-heals instead of grouping by the wrong thing.
  const storedSelect = useMemo(
    () =>
      allColumns.find(c => c.subject === viewGroupBy && isSelectProperty(c)),
    [allColumns, viewGroupBy],
  );

  const existingSelect = useMemo(
    () => allColumns.find(isSelectProperty),
    [allColumns],
  );

  // If a valid group-by is already set, trust it. Otherwise adopt an existing
  // enum property if there is one — persisted so it stays stable across reloads.
  const resolved = storedSelect?.subject ?? existingSelect?.subject;

  useEffect(() => {
    if (storedSelect) {
      return;
    }

    if (existingSelect) {
      if (canWrite) {
        setViewGroupBy(existingSelect.subject);
      }

      return;
    }

    // No enum property anywhere — create the default Status one.
    if (!canWrite || creationStartedRef.current || allColumns.length === 0) {
      return;
    }

    creationStartedRef.current = true;
    setCreating(true);

    void (async () => {
      try {
        const { subject, tags } = await createSelectPropertyOnClass(
          store,
          tableClass,
          {
            name: 'Status',
            tags: DEFAULT_STATUS_TAGS,
            max: 1,
          },
        );
        setViewGroupBy(subject);
        await onCreatedRef.current?.(subject, tags).catch(() => undefined);
      } finally {
        setCreating(false);
      }
    })().catch(() => {
      // Allow a retry on the next render if creation failed.
      creationStartedRef.current = false;
      setCreating(false);
    });
    // `allColumns.length` gates the "no enum property" decision: we must wait
    // until the class's columns have actually loaded before concluding none is
    // a select property (an empty list is the pre-load state, not "no enums").
  }, [
    storedSelect,
    existingSelect,
    canWrite,
    allColumns.length,
    store,
    tableClass,
    setViewGroupBy,
  ]);

  const status: KanbanGroupByStatus = creating
    ? 'creating'
    : resolved
      ? 'ready'
      : 'resolving';

  return { groupBy: resolved, status };
}
