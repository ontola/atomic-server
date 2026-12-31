import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import {
  ai,
  Client,
  core,
  dataBrowser,
  useArray,
  useDrive,
  useString,
} from '@tomic/react';
import {
  DIVIDER,
  DropdownMenu,
  isItem,
  DropdownItem,
} from '@tomic/resource-ui/components/Dropdown/index';
import { AutoOpenTrigger } from '@tomic/ui/components/Dropdown/AutoOpenTrigger';
import { DropdownTriggerComponent } from '@tomic/ui/components/Dropdown/DropdownTrigger';
import { buildDefaultTrigger } from '@tomic/resource-ui/components/Dropdown/DefaultTrigger';
import {
  FaArrowUpRightFromSquare,
  FaChevronDown,
  FaChevronUp,
  FaEllipsisVertical,
  FaEye,
  FaFlag,
  FaWpforms,
} from 'react-icons/fa6';
import {
  ConfirmationDialog,
  ConfirmationDialogTheme,
} from '@tomic/resource-ui/components/ConfirmationDialog';
import { ResourceCodeUsageDialog } from '../../views/CodeUsage/ResourceCodeUsageDialog';
import { addIf } from '@tomic/resource-ui/helpers/addIf';
import { isDeletable, resourceActions } from '../../actions/resourceActions';
import { useAppMenuItems } from '../../actions/appMenuItems';
import { useActionContext } from '../../actions/useActionContext';
import { runAction } from '../../actions/runAction';
import type { ActionDefinition } from '../../actions/types';
import { hasReadGrants } from '@views/PluginView/grantIdentity';
import { useAppClass, usePluginClass } from '@chunks/PluginRuns/useDriveClass';
import type { ResourceMenuOptions } from '@tomic/resource-ui/components/ResourceContextMenu/ResourceContextMenuContext';
import { useCustomContextItemsContext } from '@tomic/resource-ui/components/ResourceContextMenu/CustomContextItemsContext';
import { MoveResourceDialog } from '../MoveResourceDialog';
import {
  CoverPickerDialog,
  IconPickerDialog,
} from '@tomic/resource-ui/components/ResourceDecorations';
import { ResourceInline } from '@tomic/resource-ui/views/ResourceInline/index';
import { ResourceUsage } from '@tomic/resource-ui/components/ResourceUsage/index';
import { getDeleteDialog } from '@tomic/resource-ui/components/ResourceContextMenu/deleteDialogRegistry';
import { useAfterResourceDelete } from '../../hooks/useAfterResourceDelete';
import { useExternalApps } from '../../hooks/useExternalApps';
import { appsForResource } from '../../helpers/driveApps';
import { isErrorReportingEnabled } from '../../helpers/sentry';

const CreateTableFormDialog = lazy(() =>
  import('@tomic/table-page/TablePage/CreateTableFormDialog').then(module => ({
    default: module.CreateTableFormDialog,
  })),
);

const RunPluginDialog = lazy(() =>
  import('@chunks/PluginRuns/RunPluginDialog').then(m => ({
    default: m.RunPluginDialog,
  })),
);
const AppAccessDialog = lazy(() =>
  import('@chunks/AppPage/AppAccessDialog').then(m => ({
    default: m.AppAccessDialog,
  })),
);
const ReportAIChatDialog = lazy(() => import('@chunks/AI/ReportAIChatDialog'));

export {
  CustomContextItemsProvider,
  useCustomContextItems,
} from '@tomic/resource-ui/components/ResourceContextMenu/CustomContextItemsContext';

export { ResourceContextMenuProvider } from './ResourceContextMenuProvider';
export { ResourceContextMenuHost } from './ResourceContextMenuHost';
export { useResourceContextMenu } from './ResourceContextMenuContext';

export {
  DIVIDER,
  type DropdownItem,
} from '@tomic/resource-ui/components/Dropdown/index';

const PRIMARY_IDS: string[] = [
  'edit',
  'history',
  'share',
  'appAccess',
  'assign',
  'markDone',
  'copyLink',
  'move',
  'comment',
  'favorite',
  'restore',
];
const DANGER_IDS: string[] = ['trash', 'delete'];

/** Ids of the actions in the registry (`actions/resourceActions.tsx`). */
export const ContextMenuOptions = {
  View: 'view',
  Data: 'data',
  Edit: 'edit',
  Scope: 'scope',
  Share: 'share',
  CopyLink: 'copyLink',
  Tags: 'tags',
  Delete: 'delete',
  Restore: 'restore',
  History: 'history',
  Import: 'import',
  UseInCode: 'useInCode',
  NewChild: 'newChild',
  Export: 'export',
  Open: 'open',
  AddToChat: 'addToChat',
  Comment: 'comment',
  ReportAIChat: 'reportAIChat',
  Favorite: 'favorite',
  Parent: 'parent',
  EditAsFork: 'editAsFork',
  MergeFork: 'mergeFork',
  OpenOriginal: 'openOriginal',
  SetEmoji: 'setEmoji',
  SetCover: 'setCover',
  CreateTableForm: 'createTableForm',
  Reload: 'reload',
  Move: 'move',
  Assign: 'assign',
  AssignMe: 'assignMe',
  MarkDone: 'markDone',
  AppAccess: 'appAccess',
} as const;

export type ContextMenuOptionsUnion =
  (typeof ContextMenuOptions)[keyof typeof ContextMenuOptions];

export interface ResourceContextMenuProps extends ResourceMenuOptions {
  subject: string;
  trigger?: DropdownTriggerComponent;
  simple?: boolean;
  /** If it's the primary menu in the navbar. Used for triggering keyboard shortcut */
  isMainMenu?: boolean;
  bindActive?: (active: boolean) => void;
  /** Callback that is called after the resource was deleted */
  onAfterDelete?: () => void;
  title?: string;
  external?: boolean;
  /**
   * When set, opens the menu at this viewport point (a right-click context
   * menu) instead of anchoring to a trigger. Defaults the trigger to an
   * invisible auto-opening one unless an explicit `trigger` is given.
   */
  anchorPoint?: { x: number; y: number };
  /**
   * Render a filter input at the top so the user can type to narrow the
   * actions and run one with Enter. Enabled by default for every menu,
   * including sidebar buttons and embedded menus.
   */
  searchable?: boolean;
}

/**
 * Dropdown menu that opens a bunch of actions for some resource. Items come
 * from the central action registry. The main menu (navbar kebab / cmd+m) and
 * the right-click menu on any resource (sidebar link, table cell, kanban
 * card) share the same searchable list: right-click, type, Enter.
 */
export function ResourceContextMenu({
  subject,
  showOnly,
  trigger,
  simple,
  isMainMenu,
  title,
  external,
  bindActive,
  onAfterDelete,
  anchorPoint,
  searchable = true,
  drive,
  items: leading = [],
  run,
  readOnly,
}: ResourceContextMenuProps) {
  const [confirmingAction, setConfirmingAction] = useState<ActionDefinition>();
  const [showCustomDeleteDialog, setShowCustomDeleteDialog] = useState(false);
  const [showCodeUsageDialog, setShowCodeUsageDialog] = useState(false);
  const [showCreateTableForm, setShowCreateTableForm] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [shiftHeld, setShiftHeld] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const openCodeUsageDialog = useCallback(
    () => setShowCodeUsageDialog(true),
    [],
  );
  // undefined = never opened (dialog not mounted), boolean = mounted.
  const [emojiPickerOpen, setEmojiPickerOpen] = useState<boolean>();
  const [coverPickerOpen, setCoverPickerOpen] = useState<boolean>();
  const [moveOpen, setMoveOpen] = useState<boolean>();
  const [pluginRunOpen, setPluginRunOpen] = useState<boolean>();
  const [reportChatOpen, setReportChatOpen] = useState<boolean>();
  const [appAccessOpen, setAppAccessOpen] = useState(false);
  const openMoveDialog = useCallback(() => setMoveOpen(true), []);
  const openPluginRun = useCallback(() => setPluginRunOpen(true), []);
  const [openDrive] = useDrive();
  const currentDrive = drive ?? openDrive;
  const pluginClass = usePluginClass(currentDrive);
  const appClass = useAppClass(currentDrive);
  const openEmojiPicker = useCallback(() => setEmojiPickerOpen(true), []);
  const openCoverPicker = useCallback(() => setCoverPickerOpen(true), []);
  const ctx = useActionContext(subject, {
    external,
    drive,
    readOnly,
    onAfterDelete,
    showCodeUsageDialog: openCodeUsageDialog,
    openEmojiPicker,
    openCoverPicker,
    openMoveDialog,
    openPluginRun,
    pluginClass,
  });
  const [dataClassSubject] = useString(ctx.resource, core.properties.classtype);
  const [resourceClasses] = useArray(ctx.resource, core.properties.isA);
  const { items: customItems } = useCustomContextItemsContext();
  // From the subscribed classes: the compiler keeps what is read off the
  // resource itself, also what it read before the resource was loaded.
  const CustomDeleteDialog = getDeleteDialog(resourceClasses[0]);
  const afterDelete = useAfterResourceDelete(subject, onAfterDelete);
  const appMenu = useAppMenuItems();
  const externalApps = useExternalApps(menuOpen ? currentDrive : undefined);
  // Try to not have a useResource hook in here, as that will lead to many costly fetches when the user enters a new subject

  const handleBindActive = useCallback(
    (active: boolean) => {
      setMenuOpen(active);

      if (!active) {
        setShiftHeld(false);
        setShowAdvanced(false);
      }

      bindActive?.(active);
    },
    [bindActive],
  );

  useEffect(() => {
    if (!menuOpen) {
      return;
    }

    const updateShiftFromEvent = (e: KeyboardEvent | MouseEvent) => {
      setShiftHeld(e.shiftKey);
    };

    document.addEventListener('keydown', updateShiftFromEvent);
    document.addEventListener('keyup', updateShiftFromEvent);
    document.addEventListener('mousemove', updateShiftFromEvent);

    return () => {
      document.removeEventListener('keydown', updateShiftFromEvent);
      document.removeEventListener('keyup', updateShiftFromEvent);
      document.removeEventListener('mousemove', updateShiftFromEvent);
    };
  }, [menuOpen]);

  if (subject === undefined) {
    return null;
  }

  if (!Client.isValidSubject(subject)) {
    return null;
  }

  // A menu that names Delete explicitly (the ontology cards) means the real
  // delete of an ontology member, not a move to the Trash.
  const permanentDeleteOnly = !!showOnly?.includes(ContextMenuOptions.Delete);
  const availableActions = resourceActions.filter(action => {
    if (simple && action.section === 'view') {
      return false;
    }

    if (permanentDeleteOnly && action.id === ContextMenuOptions.Delete) {
      return isDeletable(ctx);
    }

    return action.available?.(ctx) ?? true;
  });

  const items: DropdownItem[] = [];
  // Reload sits with "Restart app" at the very bottom of the menu.
  const maintenanceItems: DropdownItem[] = [];
  let previousSection: string | undefined;

  for (const action of availableActions.filter(
    a => a.section !== 'maintenance',
  )) {
    if (previousSection !== undefined && action.section !== previousSection) {
      items.push(DIVIDER);
    }

    previousSection = action.section;

    // Classes with their own delete dialog (e.g. Forms, which can also delete
    // a results table) must always go through it — shift-to-skip and the
    // generic confirmation are only safe for the non-cascading delete.
    const usesCustomDeleteDialog =
      action.id === ContextMenuOptions.Delete && CustomDeleteDialog;

    items.push({
      id: action.id,
      label:
        shiftHeld &&
        action.danger &&
        action.dangerLabel &&
        !usesCustomDeleteDialog
          ? action.dangerLabel(ctx)
          : action.label(ctx),
      helper: action.helper(ctx),
      icon: action.icon?.(ctx),
      shortcut: simple ? undefined : action.shortcut,
      disabled: action.disabled?.(ctx),
      keywords: action.keywords,
      searchOnly:
        typeof action.searchOnly === 'function'
          ? action.searchOnly(ctx)
          : action.searchOnly,
      onClick: () => {
        const own = run?.[action.id];

        // Shift skips the confirmation dialog for danger actions.
        if (own) {
          own();
        } else if (usesCustomDeleteDialog) {
          setShowCustomDeleteDialog(true);
        } else if (action.danger && action.confirmation && !shiftHeld) {
          setConfirmingAction(action);
        } else {
          runAction(action, ctx);
        }
      },
    });
  }

  for (const action of availableActions.filter(
    a => a.section === 'maintenance',
  )) {
    maintenanceItems.push({
      id: action.id,
      label: action.label(ctx),
      helper: action.helper(ctx),
      icon: action.icon?.(ctx),
      keywords: action.keywords,
      searchOnly: true,
      onClick: () => runAction(action, ctx),
    });
  }

  // Page-specific actions lead; the menu owns their boundary with generic actions.
  // Older callers include a leading/trailing divider, which must not leak here.
  const pageItems = subject === ctx.currentSubject ? [...customItems] : [];
  while (pageItems[0] === DIVIDER) pageItems.shift();
  while (pageItems.at(-1) === DIVIDER) pageItems.pop();

  if (
    ctx.canWrite &&
    resourceClasses.includes(dataBrowser.classes.table) &&
    dataClassSubject
  ) {
    items.push({
      id: ContextMenuOptions.CreateTableForm,
      label: 'Create form from this table',
      icon: <FaWpforms />,
      onClick: () => setShowCreateTableForm(true),
    });
  }

  // An installed package has no such class, and can only have been let to read.
  if (
    menuOpen &&
    ((appClass && resourceClasses.includes(appClass)) ||
      hasReadGrants(ctx.store.getAgent()?.subject ?? '', subject))
  ) {
    items.push({
      id: ContextMenuOptions.AppAccess,
      label: 'What it can read and change',
      helper: 'See and take back what you let this app read and change',
      icon: <FaEye />,
      onClick: () => setAppAccessOpen(true),
    });
  }

  // Native apps registered in this drive that handle the resource's class.
  for (const { app, url } of appsForResource(
    externalApps,
    ctx.resource.getClasses(),
    subject,
  )) {
    items.push({
      id: `open-in-${app.subject}`,
      label: `Open in ${app.name}`,
      icon: <FaArrowUpRightFromSquare />,
      onClick: () => window.open(url, '_blank', 'noopener,noreferrer'),
    });
  }

  // Only offered where the report can be sent.
  const reportableChat =
    ctx.resource.getClasses().includes(ai.classes.aiChat) &&
    isErrorReportingEnabled();

  // Add custom items from context (if any) before filtering
  const allItems = [
    ...pageItems,
    ...addIf(pageItems.length > 0 && items.length > 0, DIVIDER),
    ...items,
    ...addIf(reportableChat, DIVIDER),
    ...addIf(reportableChat, {
      id: ContextMenuOptions.ReportAIChat,
      label: 'Report AI chat',
      helper:
        'Review the chat transcript before sharing it with the Atomic team',
      icon: <FaFlag />,
      onClick: () => setReportChatOpen(true),
    }),
  ];

  // Edit, History and Share stay on top, Move to Trash (red) at the bottom,
  // everything else sits behind the Advanced toggle. Collapsed items stay
  // findable through the filter. Menus with an explicit `showOnly` are as given.
  let groupedItems: DropdownItem[] = allItems;

  if (!showOnly) {
    const idOf = (item: DropdownItem) => (isItem(item) ? item.id : undefined);
    // "Assign…" next to "Reassign" is one choice too many.
    const primaryIds = leading.some(item => idOf(item) === 'reassign')
      ? PRIMARY_IDS.filter(id => id !== ContextMenuOptions.Assign)
      : PRIMARY_IDS;
    const primary = primaryIds.flatMap(id =>
      allItems.filter(i => idOf(i) === id),
    );
    const danger = allItems
      .filter(i => DANGER_IDS.includes(idOf(i) ?? ''))
      .map(i => (isItem(i) ? { ...i, danger: true } : i));
    const rest: DropdownItem[] = [];

    for (const item of allItems) {
      const id = idOf(item);

      if (primaryIds.includes(id ?? '') || DANGER_IDS.includes(id ?? '')) {
        continue;
      }

      // Drop dividers that would lead, trail or repeat.
      if (item === DIVIDER && (rest.length === 0 || rest.at(-1) === DIVIDER)) {
        continue;
      }

      rest.push(
        isItem(item) && !showAdvanced ? { ...item, searchOnly: true } : item,
      );
    }

    while (rest.at(-1) === DIVIDER) rest.pop();

    groupedItems = [
      ...primary,
      ...addIf(rest.some(isItem), {
        id: 'advanced',
        label: 'Advanced',
        helper: 'Show or hide the other actions',
        icon: showAdvanced ? <FaChevronUp /> : <FaChevronDown />,
        keepOpen: true,
        onClick: () => setShowAdvanced(v => !v),
      }),
      ...(showAdvanced ? rest : rest.filter(isItem)),
      ...addIf(danger.length > 0, DIVIDER),
      ...danger,
    ];
  }

  // The navbar's More menu ends with places in the app (settings, drives,
  // feedback), below this page's own actions, then the maintenance group.
  if (isMainMenu && !showOnly) {
    groupedItems.push(
      DIVIDER,
      ...appMenu.find,
      DIVIDER,
      ...maintenanceItems,
      ...appMenu.maintenance,
    );
  } else {
    groupedItems.push(
      ...addIf(maintenanceItems.length > 0, DIVIDER),
      ...maintenanceItems,
    );
  }

  const filteredItems = showOnly
    ? groupedItems.filter(item => !isItem(item) || showOnly.includes(item.id))
    : groupedItems;

  const triggerComp =
    trigger ??
    (anchorPoint
      ? AutoOpenTrigger
      : buildDefaultTrigger(
          <FaEllipsisVertical />,
          title ?? `Open ${ctx.resource.title} menu`,
        ));

  const confirmation = confirmingAction?.confirmation;

  return (
    <>
      <DropdownMenu
        items={[
          ...leading,
          ...addIf(leading.length > 0, DIVIDER),
          ...filteredItems,
        ]}
        Trigger={triggerComp}
        isMainMenu={isMainMenu}
        searchable={searchable}
        bindActive={handleBindActive}
        anchorPoint={anchorPoint}
      />
      {showCreateTableForm && dataClassSubject && (
        <Suspense fallback={null}>
          <CreateTableFormDialog
            key={subject}
            table={ctx.resource}
            dataClassSubject={dataClassSubject}
            onClose={() => setShowCreateTableForm(false)}
          />
        </Suspense>
      )}
      <ConfirmationDialog
        title={confirmation?.title(ctx) ?? ''}
        show={confirmingAction !== undefined}
        bindShow={show => {
          if (!show) {
            setConfirmingAction(undefined);
          }
        }}
        theme={ConfirmationDialogTheme.Alert}
        confirmLabel={confirmation?.confirmLabel(ctx)}
        onConfirm={() => {
          if (confirmingAction) runAction(confirmingAction, ctx);
        }}
      >
        {confirmingAction?.id === 'delete' ? (
          <>
            <p>
              <span>Are you sure you want to delete</span>{' '}
              <ResourceInline subject={ctx.subject} />
            </p>
            <ResourceUsage resource={ctx.resource} />
          </>
        ) : (
          confirmation?.body(ctx)
        )}
      </ConfirmationDialog>
      {CustomDeleteDialog && (
        <CustomDeleteDialog
          resource={ctx.resource}
          show={showCustomDeleteDialog}
          bindShow={setShowCustomDeleteDialog}
          onDeleted={afterDelete}
        />
      )}
      {/* Use the menu's own subject, not the current page's — a right-click can
       * target a resource other than the one being viewed. */}
      <ResourceCodeUsageDialog
        subject={subject}
        show={showCodeUsageDialog}
        bindShow={setShowCodeUsageDialog}
      />
      {/* Mounted lazily on first use — most menus never open these. */}
      {emojiPickerOpen !== undefined && (
        <IconPickerDialog
          resource={ctx.resource}
          show={emojiPickerOpen}
          onShowChange={setEmojiPickerOpen}
        />
      )}
      {coverPickerOpen !== undefined && (
        <CoverPickerDialog
          resource={ctx.resource}
          show={coverPickerOpen}
          onShowChange={setCoverPickerOpen}
        />
      )}
      {moveOpen !== undefined && (
        <MoveResourceDialog
          subject={subject}
          show={moveOpen}
          onShowChange={setMoveOpen}
        />
      )}
      {pluginRunOpen !== undefined && ctx.drive !== undefined && (
        <Suspense fallback={null}>
          <RunPluginDialog
            resource={ctx.resource}
            drive={ctx.drive}
            show={pluginRunOpen}
            onShowChange={setPluginRunOpen}
          />
        </Suspense>
      )}
      {appAccessOpen && (
        <Suspense fallback={null}>
          <AppAccessDialog
            app={subject}
            onClosed={() => setAppAccessOpen(false)}
          />
        </Suspense>
      )}
      {reportChatOpen !== undefined && (
        <Suspense fallback={null}>
          <ReportAIChatDialog
            subject={subject}
            show={reportChatOpen}
            onClose={() => setReportChatOpen(false)}
            onClosed={() => setReportChatOpen(undefined)}
          />
        </Suspense>
      )}
    </>
  );
}
