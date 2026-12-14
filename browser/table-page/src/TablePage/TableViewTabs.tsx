import { resourceTheme } from '@tomic/resource-ui/theme';
import { appsForClass } from '@tomic/resource-ui/helpers/driveApps';
import { TableRowSelectionActions } from '@tomic/table';
import {
  dataBrowser,
  Property,
  useResource,
  useResources,
  useCanWrite,
  useStore,
  useString,
  useTitle,
} from '@tomic/react';
import { useCallback, useContext, useMemo, useState, type JSX } from 'react';
import { css, styled } from 'styled-components';
import { ghostButtonStyles } from '@tomic/ui/components/Button';
import {
  DndContext,
  PointerSensor,
  TouchSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
  type Modifier,
} from '@dnd-kit/core';
import {
  SortableContext,
  arrayMove,
  horizontalListSortingStrategy,
  useSortable,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  FaCheck,
  FaCopy,
  FaFilter,
  FaPencil,
  FaPlus,
  FaTableColumns,
  FaWindowMaximize,
  FaTrash,
} from 'react-icons/fa6';
import {
  DIVIDER,
  DropdownMenu,
  DropdownItem,
} from '@tomic/resource-ui/components/Dropdown/index';
import { buildDefaultTrigger } from '@tomic/resource-ui/components/Dropdown/DefaultTrigger';
import { AutoOpenTrigger } from '@tomic/ui/components/Dropdown/AutoOpenTrigger';
import {
  ConfirmationDialog,
  ConfirmationDialogTheme,
} from '@tomic/resource-ui/components/ConfirmationDialog';
import { InputStyled } from '@tomic/ui/components/forms/InputStyles';
import { TablePageContext } from './tablePageContext.js';
import {
  useResourceUIHost,
  type DriveApps,
} from '@tomic/resource-ui/ResourceUIHost';
import type { DerivedColumnSpec } from './derivedColumns.js';
import { derivedFilterKey, filterKey } from './tableFiltering.js';
import { usePropertyTitles } from './helpers/usePropertyTitles.js';
import { ColumnFilterDropdown } from './ColumnFilterDropdown.js';
import {
  normalizeViewKind,
  isDefaultSyncableCollectionName,
  VIEW_KINDS,
  VIEW_KIND_LABELS,
  VIEW_KIND_ICONS,
  ViewKind,
} from './tableViewKinds.js';
import {
  canChangeViewType,
  canDeleteView,
  viewTypeKey,
} from './viewTypeChoice.js';
import { QuickAddDialog } from './QuickAddDialog.js';
import type { QuickAddSpec } from './quickAdd.js';
import { QuickFilterField } from './QuickFilterField.js';
import {
  externalViews,
  offeredViewKinds,
  resolveView,
  setupViewBindings,
  setupRequiredKinds,
  type ViewBindingSubjects,
  type ViewManifest,
  type ViewRendererReference,
} from './viewCatalog.js';
import { CatalogViewReview } from './CatalogViewReview.js';
import { viewApprovalKey } from './viewApproval.js';
import { resolveViewBundle } from './viewBundle.js';

/** Tabs sit in a row: a dragged one must not wander off it. */
const keepHorizontal: Modifier = ({ transform }) => ({ ...transform, y: 0 });
const defaultKinds: ViewKind[] = VIEW_KINDS.filter(
  kind => kind !== 'syncables' && kind !== 'syncable-collection',
);

interface TableViewTabsProps {
  /** Owning drive, for a table opened independently of the active drive. */
  drive?: string;
  /** The class of this table's rows, which decides what apps can show it. */
  rowClass: string;
  /** Supplied by the host; omitted means retain native view discovery fallback. */
  viewCatalogUrl?: string;
  builtinKinds?: ViewKind[];
  refreshViews?: () => void;
  catalog?: ViewManifest[];
  catalogFailed?: boolean;
  requestedView?: string;
  approveView?: (key: string) => void;
  views: string[];
  activeView: string | undefined;
  setActiveView: (subject: string) => void;
  createView: (
    kind?: ViewKind | string,
    label?: string,
    bindings?: ViewBindingSubjects,
    renderer?: ViewRendererReference | null,
    onSaved?: () => void,
  ) => void;
  setViewKind: (
    subject: string,
    kind: ViewKind | string,
    label?: string,
    bindings?: ViewBindingSubjects,
    renderer?: ViewRendererReference | null,
    onSaved?: () => void,
  ) => void;
  duplicateView: (subject: string) => void;
  deleteView: (subject: string) => void;
  /** Persist a new tab order. */
  reorderViews: (views: string[]) => void;
  viewName: string;
  renameView: (name: string, subject?: string) => void;
  allColumns: Property[];
  columns: Property[];
  /** The view's computed columns — filterable, like the stored ones. */
  derivedColumns: DerivedColumnSpec[];
  showColumn: (subject: string) => void;
  hideColumn: (subject: string) => void;
  /**
   * Properties the active view kind uses structurally (a timer's start/end, a
   * kanban's group-by). Toggling them would be a lie — the view renders them
   * either way — so they're shown as locked instead.
   */
  lockedColumns: ReadonlySet<string>;
  /** Why those are locked, e.g. "Always used by the timer view". */
  lockedReason: string;
  canWrite: boolean;
  /** The active view's create button, if it has one. */
  quickAdd: QuickAddSpec | undefined;
  /** Persist the active view's create button (undefined removes it). */
  setQuickAdd: (spec: QuickAddSpec | undefined) => void | Promise<void>;
  /**
   * The quick filter over the rows the view shows. Absent for views that show
   * no rows (a dashboard, an app).
   */
  quickFilter?: { value: string; onChange: (value: string) => void };
}

/**
 * The view-settings row (Notion-style): one tab per saved View on the left
 * with a `+` to add one, and a column-visibility menu on the right. The active
 * tab is renamed inline by double-clicking it.
 */
export function TableViewTabs(props: TableViewTabsProps): JSX.Element {
  const { DriveApps: Apps, reportError } = useResourceUIHost();

  return (
    <Apps drive={props.drive}>
      {driveApps => (
        <TableViewTabsContent
          {...props}
          driveApps={driveApps}
          reportError={reportError}
        />
      )}
    </Apps>
  );
}

function TableViewTabsContent({
  rowClass,
  viewCatalogUrl,
  catalog,
  requestedView,
  approveView,
  catalogFailed,
  driveApps,
  builtinKinds = defaultKinds,
  refreshViews,
  views,
  activeView,
  setActiveView,
  createView,
  setViewKind,
  duplicateView,
  deleteView,
  reorderViews,
  viewName,
  renameView,
  allColumns,
  columns,
  derivedColumns,
  showColumn,
  hideColumn,
  lockedColumns,
  lockedReason,
  canWrite,
  quickAdd,
  setQuickAdd,
  quickFilter,
  reportError,
}: TableViewTabsProps & {
  driveApps: DriveApps;
  reportError: (error: unknown) => void;
}): JSX.Element {
  // A table with no saved views yet still shows one implicit "Default View" tab.
  const tabs = views.length > 0 ? views : [undefined];

  const refreshApps = () => {
    driveApps.refresh();
    refreshViews?.();
  };

  const apps = appsForClass(driveApps.apps, rowClass);
  const typesBySubject = useViewTypes(views);
  const store = useStore();
  const { tableSubject } = useContext(TablePageContext);
  const tableResource = useResource(tableSubject);
  const rowClassResource = useResource(rowClass);
  const canWriteSchema = useCanWrite(rowClassResource);
  const { navigate, search } = useResourceUIHost();
  const [choice, setChoice] = useState<{
    id: string;
    target?: string;
    table: string;
  }>();
  const currentChoice = choice?.table === tableSubject ? choice : undefined;
  const agent = store.getAgent()?.subject;
  const reviewing = currentChoice?.id ?? requestedView;

  const closeReview = () => {
    setChoice(undefined);
    if (requestedView)
      void navigate({
        to: '.',
        replace: true,
        search: previous =>
          previous.subject === search.subject &&
          previous.addView === requestedView
            ? { ...previous, addView: undefined }
            : previous,
      });
  };

  const activeResource = useResource(activeView ?? 'unknown-subject');
  const [savedGroupBy] = useString(
    activeResource,
    dataBrowser.properties.viewGroupBy,
  );
  const [savedEnd] = useString(
    activeResource,
    dataBrowser.properties.viewEndProp,
  );
  const currentKind = activeView ? typesBySubject.get(activeView) : undefined;
  const savedBindings = useMemo((): Record<string, string> => {
    if (!activeView || !savedGroupBy) return {};

    if (currentKind === 'timer')
      return { start: savedGroupBy, ...(savedEnd ? { end: savedEnd } : {}) };

    if (currentKind === 'issues') return { status: savedGroupBy };

    if (currentKind === 'kanban') return { groupBy: savedGroupBy };

    if (currentKind === 'calendar') return { date: savedGroupBy };

    return {};
  }, [activeView, currentKind, savedEnd, savedGroupBy]);
  const offeredKinds = useMemo(() => {
    if (!catalog) return builtinKinds;

    const catalogChoices = offeredViewKinds(
      catalog,
      allColumns,
      savedBindings,
      currentKind,
    ).filter(kind => builtinKinds.includes(kind));
    const extensionChoices = builtinKinds.filter(
      kind => !defaultKinds.includes(kind),
    );

    return [...catalogChoices, ...extensionChoices];
  }, [catalog, allColumns, savedBindings, currentKind, builtinKinds]);
  const setupKinds = useMemo(
    () => setupRequiredKinds(catalog, allColumns, savedBindings, currentKind),
    [catalog, allColumns, savedBindings, currentKind],
  );
  const selectViewKind = useCallback(
    async (kind: ViewKind, subject?: string) => {
      const manifest = catalog?.find(entry => entry.id === kind);

      const base = () => {
        if (!subject) {
          createView(kind);

          return;
        }

        if (catalog) setViewKind(subject, kind, undefined, undefined, null);
        else setViewKind(subject, kind);
      };

      if (!manifest) {
        base();

        return;
      }

      const resolution = resolveView(
        manifest,
        allColumns,
        manifest.id === currentKind ? savedBindings : {},
      );

      if (resolution.status === 'incompatible') return;
      const bundle = viewCatalogUrl
        ? resolveViewBundle(viewCatalogUrl, manifest.bundle)
        : undefined;
      const renderer = bundle
        ? {
            id: manifest.id,
            version: bundle.version,
            url: bundle.url,
            sha256: bundle.sha256,
          }
        : null;

      try {
        let bindings: ViewBindingSubjects = resolution.bindings;

        if (resolution.status === 'setup') {
          if (Object.keys(resolution.missing).length > 0 && !canWriteSchema) {
            throw new Error(
              `You do not have permission to set up the ${manifest.name} view for this table.`,
            );
          }

          bindings = await setupViewBindings(
            store,
            rowClassResource,
            manifest,
            resolution,
            tableResource,
          );
        }

        if (subject) setViewKind(subject, kind, undefined, bindings, renderer);
        else createView(kind, undefined, bindings, renderer);
      } catch (error) {
        reportError(error);
      }
    },
    [
      allColumns,
      canWriteSchema,
      catalog,
      createView,
      currentKind,
      reportError,
      rowClassResource,
      savedBindings,
      setViewKind,
      store,
      tableResource,
      viewCatalogUrl,
    ],
  );

  const candidates = useMemo(
    () =>
      viewCatalogUrl && catalog
        ? externalViews(catalog, viewCatalogUrl).filter(
            entry => resolveView(entry, allColumns).status === 'compatible',
          )
        : [],
    [viewCatalogUrl, catalog, allColumns],
  );
  const review = candidates.find(view => view.id === reviewing);

  // The plus button and both sections of the tab menu must agree.
  const options: ViewOption[] = [
    ...offeredKinds.map(kind => {
      const Icon = VIEW_KIND_ICONS[kind];

      return {
        id: kind,
        label: setupKinds.has(kind)
          ? `${VIEW_KIND_LABELS[kind]} (requires setup)`
          : VIEW_KIND_LABELS[kind],
        icon: <Icon />,
        choose: (subject?: string) => selectViewKind(kind, subject),
      };
    }),
    ...candidates.map(entry => ({
      id: 'catalog/' + entry.id,
      label: entry.name,
      icon: <FaWindowMaximize />,
      choose: (target?: string) =>
        setChoice({ id: entry.id, target, table: tableSubject }),
    })),
    ...apps.map(app => ({
      id: app.subject,
      label: app.name,
      icon: <FaWindowMaximize />,
      choose: (subject?: string) =>
        subject
          ? setViewKind(subject, app.subject, app.name)
          : createView(app.subject, app.name),
    })),
  ];

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    // Touch scrolls the tab strip, so dragging a tab takes a press first.
    useSensor(TouchSensor, {
      activationConstraint: { delay: 250, tolerance: 8 },
    }),
  );

  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) {
      return;
    }

    const from = views.indexOf(active.id as string);
    const to = views.indexOf(over.id as string);

    if (from !== -1 && to !== -1) {
      reorderViews(arrayMove(views, from, to));
    }
  };

  return (
    <Bar>
      {review && canWrite && viewCatalogUrl ? (
        <CatalogViewReview
          key={JSON.stringify([tableSubject, review.id, viewCatalogUrl, agent])}
          manifest={review}
          columns={allColumns}
          table={tableResource}
          catalogUrl={viewCatalogUrl}
          onClose={closeReview}
          onConfirm={renderer => {
            if (agent !== store.getAgent()?.subject) return;
            const key = viewApprovalKey(store, tableResource, renderer);

            const saved = () => {
              if (key) approveView?.(key);
            };

            const kind = 'catalog/' + review.id;
            if (currentChoice?.target)
              setViewKind(
                currentChoice.target,
                kind,
                review.name,
                undefined,
                renderer,
                saved,
              );
            else createView(kind, review.name, undefined, renderer, saved);
          }}
        />
      ) : reviewing && (catalog || catalogFailed) ? (
        <ConfirmationDialog
          show
          title='View unavailable'
          confirmLabel='OK'
          onCancel={closeReview}
          onConfirm={closeReview}
        >
          {catalogFailed
            ? 'The view catalog could not be loaded.'
            : !canWrite
              ? 'You need permission to add a view to this table.'
              : 'This view is unavailable or the table has no matching columns.'}
        </ConfirmationDialog>
      ) : null}
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        modifiers={[keepHorizontal]}
        onDragEnd={handleDragEnd}
      >
        <SortableContext items={views} strategy={horizontalListSortingStrategy}>
          <Tabs role='tablist'>
            {tabs.map((subject, i) => (
              <ViewTab
                key={subject ?? `implicit-${i}`}
                subject={subject}
                active={subject === activeView || (!activeView && i === 0)}
                fallbackName={subject ? undefined : viewName}
                canWrite={canWrite}
                onSelect={() => subject && setActiveView(subject)}
                onRename={name => renameView(name, subject)}
                options={options}
                canChangeType={
                  !!subject && canChangeViewType(subject, typesBySubject)
                }
                canDelete={!subject || canDeleteView(subject, typesBySubject)}
                refreshApps={refreshApps}
                duplicateView={duplicateView}
                deleteView={deleteView}
                classProperties={allColumns}
                quickAdd={quickAdd}
                setQuickAdd={setQuickAdd}
              />
            ))}
            {canWrite && (
              <AddViewMenu options={options} refreshApps={refreshApps} />
            )}
          </Tabs>
        </SortableContext>
      </DndContext>
      <Actions>
        <RowSelectionActions />
        {quickFilter && (
          <QuickFilterField
            value={quickFilter.value}
            onChange={quickFilter.onChange}
          />
        )}
        <FilterMenu columns={columns} derivedColumns={derivedColumns} />
        <ColumnsMenu
          allColumns={allColumns}
          columns={columns}
          showColumn={showColumn}
          hideColumn={hideColumn}
          lockedColumns={lockedColumns}
          lockedReason={lockedReason}
          canWrite={canWrite}
        />
      </Actions>
    </Bar>
  );
}

/**
 * Each saved view's type (built-in kind or app subject), live, so the tab menu
 * knows which choices would leave a type with no view left (#1806).
 */
function useViewTypes(views: string[]): Map<string, string> {
  // `useResources` wants a stable array; the tab list's identity may not be.
  const key = views.join('\n');
  const stableViews = useMemo(() => (key ? key.split('\n') : []), [key]);
  const resources = useResources(stableViews);

  return useMemo(
    () =>
      new Map(
        stableViews.map(s => [
          s,
          viewTypeKey(
            resources.get(s)?.get(dataBrowser.properties.viewKind) as
              | string
              | undefined,
          ),
        ]),
      ),
    [stableViews, resources],
  );
}

const AddViewTrigger = buildDefaultTrigger(<FaPlus />, () => 'Add view');

interface ViewOption {
  id: string;
  label: string;
  icon: JSX.Element;
  choose(subject?: string): void;
}

function viewItem(
  option: ViewOption,
  prefix = '',
  subject?: string,
): DropdownItem {
  return {
    id: prefix + option.id,
    label: option.label,
    icon: option.icon,
    onClick: () => option.choose(subject),
  };
}

function AddViewMenu({
  options,
  refreshApps,
}: {
  options: ViewOption[];
  refreshApps: () => void;
}): JSX.Element {
  const items = options.map(option => viewItem(option));

  return (
    <DropdownMenu
      Trigger={AddViewTrigger}
      items={items}
      bindActive={active => active && refreshApps()}
    />
  );
}

/**
 * Appears while rows are ticked ("select mode"): how many, and what to do with
 * them. Sits next to the filter button, where the other table actions live.
 */
function RowSelectionActions(): JSX.Element | null {
  const { selectedRows, clearRowSelection, deleteSelectedRows } =
    useContext(TablePageContext);

  return (
    <TableRowSelectionActions
      count={selectedRows.size}
      Button={IconBtn}
      onDelete={() => {
        void deleteSelectedRows();
      }}
      onClear={clearRowSelection}
      messages={{
        label: 'Selected rows',
        count: <>{selectedRows.size} selected</>,
        delete: 'Delete selected rows',
        clear: 'Clear selection',
      }}
    />
  );
}

const FilterTrigger = buildDefaultTrigger(<FaFilter />, () => 'Filter');

/** Dropdown that adds a filter for one of the table's columns. */
function FilterMenu({
  columns,
  derivedColumns,
}: {
  columns: Property[];
  derivedColumns: DerivedColumnSpec[];
}): JSX.Element {
  const { filters, addFilter } = useContext(TablePageContext);
  const titles = usePropertyTitles(columns);

  const items = useMemo((): DropdownItem[] => {
    const taken = new Set(filters.map(filterKey));
    const available = columns.filter(c => !taken.has(c.subject));
    // A computed column narrows rows too — the store evaluates it per row, so
    // "logged more than an hour" or "due" is a filter like any other.
    const availableDerived = derivedColumns.filter(
      spec => !taken.has(derivedFilterKey(spec.id)),
    );

    if (available.length === 0 && availableDerived.length === 0) {
      return [];
    }

    return [
      {
        id: 'filter-header',
        label: 'Filter rows by a column',
        header: true,
        onClick: () => undefined,
      },
      ...available.map(c => ({
        id: c.subject,
        label: titles.get(c.subject)!,
        onClick: () => addFilter(c.subject),
      })),
      ...availableDerived.map(spec => ({
        id: derivedFilterKey(spec.id),
        label: spec.label,
        onClick: () => addFilter(derivedFilterKey(spec.id)),
      })),
    ];
  }, [columns, derivedColumns, filters, addFilter, titles]);

  // `DropdownMenu` with an empty item list recurses forever in its
  // index-finder, so render a disabled button when there's nothing to filter
  // (columns still loading, or every column already filtered).
  if (items.length === 0) {
    return (
      <IconBtn disabled title='Filter' type='button'>
        <FaFilter />
      </IconBtn>
    );
  }

  return <ColumnFilterDropdown Trigger={FilterTrigger} items={items} />;
}

function ViewTab({
  subject,
  active,
  fallbackName,
  canWrite,
  onSelect,
  onRename,
  options,
  canChangeType,
  canDelete,
  refreshApps,
  duplicateView,
  deleteView,
  classProperties,
  quickAdd,
  setQuickAdd,
}: {
  subject: string | undefined;
  active: boolean;
  fallbackName?: string;
  canWrite: boolean;
  onSelect: () => void;
  onRename: (name: string) => void;
  options: ViewOption[];
  /** Another view of this one's type remains, so changing it hides nothing. */
  canChangeType: boolean;
  /** False for the last table view while other views exist. */
  canDelete: boolean;
  /** Asks the drive for its apps again; called as the menu opens. */
  refreshApps: () => void;
  duplicateView: (subject: string) => void;
  deleteView: (subject: string) => void;
  classProperties: Property[];
  quickAdd: QuickAddSpec | undefined;
  setQuickAdd: (spec: QuickAddSpec | undefined) => void | Promise<void>;
}): JSX.Element {
  const resource = useResource(subject ?? 'unknown-subject');
  const [title] = useTitle(resource);
  const [storedKind] = useString(resource, dataBrowser.properties.viewKind);
  const currentKind = normalizeViewKind(storedKind);
  const ownType = viewTypeKey(storedKind);
  const storedName = subject
    ? title || 'Untitled view'
    : (fallbackName ?? 'View');
  const name =
    currentKind === 'syncable-collection' &&
    isDefaultSyncableCollectionName(storedName)
      ? 'Syncable Collections'
      : storedName;
  const ViewKindIcon = ownType.startsWith('catalog/')
    ? FaWindowMaximize
    : VIEW_KIND_ICONS[currentKind];

  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(name);
  // The implicit tab of a table with no saved views has nothing to reorder.
  const sortable = useSortable({
    id: subject ?? 'implicit',
    disabled: !subject || !canWrite || editing,
  });
  // The cursor point of an open context menu (right-click, or clicking the
  // already-active tab). `undefined` = closed.
  const [menuPoint, setMenuPoint] = useState<{ x: number; y: number }>();
  const [showDelete, setShowDelete] = useState(false);
  const [quickAddEditor, setQuickAddEditor] = useState<{
    editing: QuickAddSpec | undefined;
    save: typeof setQuickAdd;
  }>();
  const bindQuickAddEditor = useCallback((visible: boolean) => {
    if (!visible) setQuickAddEditor(undefined);
  }, []);

  const startRename = () => {
    setDraft(name);
    setEditing(true);
  };

  // The menu is only meaningful for saved views (real subject) with write access.
  const hasMenu = canWrite && !!subject;

  const openMenuAt = (e: React.MouseEvent) => {
    if (!hasMenu) {
      return;
    }

    e.preventDefault();
    setMenuPoint({ x: e.clientX, y: e.clientY });
  };

  const menuItems: DropdownItem[] = subject
    ? [
        {
          id: 'rename',
          label: 'Rename',
          icon: <FaPencil />,
          onClick: startRename,
        },
        {
          id: 'duplicate',
          label: 'Duplicate',
          icon: <FaCopy />,
          onClick: () => duplicateView(subject),
        },
        {
          id: 'delete',
          label: 'Delete',
          icon: <FaTrash />,
          disabled: !canDelete,
          helper: canDelete
            ? undefined
            : 'The last table view stays, so the rows can always be seen as a table.',
          onClick: () => setShowDelete(true),
        },
        // Only on the active tab: `setQuickAdd` writes to the active view, so
        // offering it elsewhere would edit a view the user is not looking at.
        ...(active
          ? [
              DIVIDER,
              {
                id: 'quick-add',
                label: quickAdd ? 'Edit the add button' : 'Add a create button',
                helper:
                  'A button above the rows that creates one — "Log a feed", "Add item".',
                icon: <FaPlus />,
                onClick: () =>
                  setQuickAddEditor({ editing: quickAdd, save: setQuickAdd }),
              },
            ]
          : []),
        // Picking a type adds a view of it next to this one (#1806): the user
        // should always be able to switch between all the applicable views,
        // so no choice here takes one away. Same list as the `+` tab.
        DIVIDER,
        {
          id: 'add-view',
          label: 'Add a view',
          header: true,
          onClick: () => undefined,
        },
        ...options.map(option => viewItem(option, 'add-')),
        // Changing this view in place, only while another view of its type
        // remains — so the last table view can never be converted away.
        ...(canChangeType
          ? [
              DIVIDER,
              {
                id: 'change-view',
                label: 'Change this view to',
                header: true,
                onClick: () => undefined,
              },
              ...options
                .filter(option => option.id !== ownType)
                .map(option => viewItem(option, 'kind-', subject)),
            ]
          : []),
      ]
    : [];

  if (editing) {
    return (
      <TabInput
        autoFocus
        value={draft}
        onChange={e => setDraft(e.target.value)}
        onBlur={() => {
          const trimmed = draft.trim();

          if (trimmed && trimmed !== name) {
            onRename(trimmed);
          }

          setEditing(false);
        }}
        onKeyDown={e => {
          if (e.key === 'Enter') {
            (e.target as HTMLInputElement).blur();
          } else if (e.key === 'Escape') {
            setDraft(name);
            setEditing(false);
          }
        }}
      />
    );
  }

  return (
    <>
      <Tab
        ref={sortable.setNodeRef}
        style={{
          transform: CSS.Translate.toString(sortable.transform),
          transition: sortable.transition,
          opacity: sortable.isDragging ? 0.6 : undefined,
        }}
        {...sortable.attributes}
        {...sortable.listeners}
        role='tab'
        aria-selected={active}
        $active={active}
        onClick={e => {
          // Clicking the already-active tab opens its menu; otherwise select.
          if (active && hasMenu) {
            openMenuAt(e);
          } else {
            onSelect();
          }
        }}
        onContextMenu={openMenuAt}
        type='button'
      >
        <ViewKindIcon />
        {name}
      </Tab>
      {menuPoint && (
        <DropdownMenu
          items={menuItems}
          Trigger={AutoOpenTrigger}
          anchorPoint={menuPoint}
          bindActive={a => (a ? refreshApps() : setMenuPoint(undefined))}
        />
      )}
      {quickAddEditor && (
        <QuickAddDialog
          open
          bindShow={bindQuickAddEditor}
          classProperties={classProperties}
          editing={quickAddEditor.editing}
          onSave={quickAddEditor.save}
        />
      )}
      {subject && (
        <ConfirmationDialog
          title='Delete view'
          show={showDelete}
          bindShow={setShowDelete}
          theme={ConfirmationDialogTheme.Alert}
          confirmLabel='Delete'
          onConfirm={() => deleteView(subject)}
        >
          <p>
            Are you sure you want to delete the <strong>{name}</strong> view?
            This only removes the view, not the rows.
          </p>
        </ConfirmationDialog>
      )}
    </>
  );
}

const ColumnsTrigger = buildDefaultTrigger(
  <FaTableColumns />,
  () => 'Toggle properties',
);

/**
 * Dropdown that shows/hides the table's properties. A `DropdownMenu` rather
 * than its own popover so it matches every other menu here: whole-row targets,
 * a header saying what it does, and keyboard navigation for free. Rows keep the
 * menu open, since toggling several columns is the normal case.
 */
function ColumnsMenu({
  allColumns,
  columns,
  showColumn,
  hideColumn,
  lockedColumns,
  lockedReason,
  canWrite,
}: {
  allColumns: Property[];
  columns: Property[];
  showColumn: (subject: string) => void;
  hideColumn: (subject: string) => void;
  lockedColumns: ReadonlySet<string>;
  lockedReason: string;
  canWrite: boolean;
}): JSX.Element {
  const titles = usePropertyTitles(allColumns);
  const visible = useMemo(
    () => new Set(columns.map(c => c.subject)),
    [columns],
  );

  const items = useMemo((): DropdownItem[] => {
    if (allColumns.length === 0) {
      return [];
    }

    return [
      {
        id: 'columns-header',
        label: 'Toggle properties',
        header: true,
        onClick: () => undefined,
      },
      ...allColumns.map(column => {
        const locked = lockedColumns.has(column.subject);
        // A locked property is rendered by the view whatever the config says,
        // so it reads as shown regardless.
        const shown = locked || visible.has(column.subject);

        return {
          id: column.subject,
          label: titles.get(column.subject)!,
          // A check on the shown ones, matching how the view-type section of
          // the tab menu marks its current choice.
          icon: shown ? <FaCheck /> : <CheckPlaceholder />,
          helper: locked
            ? lockedReason
            : shown
              ? 'Hide this property'
              : 'Show this property',
          disabled: locked,
          keepOpen: true,
          onClick: () =>
            shown ? hideColumn(column.subject) : showColumn(column.subject),
        };
      }),
    ];
  }, [
    allColumns,
    visible,
    showColumn,
    hideColumn,
    titles,
    lockedColumns,
    lockedReason,
  ]);

  if (!canWrite || items.length === 0) {
    return (
      <IconBtn disabled title='Toggle properties' type='button'>
        <FaTableColumns />
      </IconBtn>
    );
  }

  return (
    <DropdownMenu
      Trigger={ColumnsTrigger}
      items={items}
      // Only worth a filter box once scanning the list stops being instant.
    />
  );
}

const Bar = styled.div`
  min-width: 0;
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  padding-block: 0.25rem;
`;

const Tabs = styled.div`
  flex: 1;
  min-width: 0;
  overflow-x: auto;
  overscroll-behavior-x: contain;
  scrollbar-width: thin;
  > * {
    flex-shrink: 0;
  }
  display: flex;
  align-items: center;
  gap: 0.25rem;
`;

const Actions = styled.div`
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 0.25rem;
`;

const IconBtn = styled.button`
  ${ghostButtonStyles}
  justify-content: center;
  height: 1.85rem;
  width: 1.85rem;
  padding: 0;
`;

const Tab = styled.button<{ $active: boolean }>`
  ${ghostButtonStyles}
  height: 1.85rem;
  white-space: nowrap;
  font-size: inherit;
  ${p =>
    p.$active &&
    css`
      background-color: ${resourceTheme(p.theme).colors.bg1};
      color: ${resourceTheme(p.theme).colors.text};
      font-weight: bold;
    `}
`;

const TabInput = styled(InputStyled)`
  height: 1.85rem;
  width: 10rem;
  font-weight: bold;
`;

/** Keeps unchecked rows aligned with the checked ones. */
const CheckPlaceholder = styled.span`
  display: inline-block;
  width: 1em;
`;
