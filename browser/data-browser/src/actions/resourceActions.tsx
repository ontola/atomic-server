import toast from 'react-hot-toast';
import { canonicalizeScheme } from '@tomic/lib';
import {
  canvas,
  conversations,
  core,
  dataBrowser,
  forks,
  server,
  taskSchema,
  type Resource,
} from '@tomic/react';
import {
  FaArrowRightFromBracket,
  FaArrowUpRightFromSquare,
  FaChartPie,
  FaCheck,
  FaClock,
  FaCode,
  FaCodeBranch,
  FaCodeMerge,
  FaDownload,
  FaFaceSmile,
  FaImage,
  FaMagnifyingGlass,
  FaComments,
  FaPencil,
  FaFolderTree,
  FaPlay,
  FaPlus,
  FaRotateLeft,
  FaRotateRight,
  FaTrashCanArrowUp,
  FaRegStar,
  FaLink,
  FaShare,
  FaStar,
  FaTags,
  FaTrash,
  FaTurnUp,
  FaUserCheck,
  FaUserPlus,
  FaWindowMaximize,
} from 'react-icons/fa6';
import { atomicArgu } from '@tomic/resource-ui/ontologies/atomic-argu';
import { getOrCreateForksFolder } from '../helpers/forksFolder';
import {
  constructOpenURL,
  dataURL,
  editURL,
  historyURL,
  importerURL,
} from '../helpers/navigation';
import { sameDrive } from '../helpers/driveSubjects';
import { isContentAddressed } from '../helpers/propertyIdentity';
import { paths } from '../routes/paths';
import { shortcuts } from './shortcuts';
import type { ActionContext, ActionDefinition } from './types';
import { useMemberNames } from '../views/Conversation/ConversationTitle';
import { leaveConversation } from '../helpers/conversations/hiddenConversations';
import { moveToTrash } from '../helpers/trash';
import { removeRecentResource } from '../helpers/recentResources';
import { openSearchOverlay } from '../components/overlayState';
import { AIIcon } from '@tomic/resource-ui/components/AI/AIIcon';
import { openShareDialog } from '../components/Share/shareDialogState';
import { openAssignDialog } from '../components/Assign/assignDialogState';
import { includesAgent } from '@tomic/resource-ui/helpers/agentChoices';
import { assignAgent } from '@tomic/resource-ui/components/forms/ValueForm/AssignMeButton';
import { setDone } from '../helpers/tasks/done';
import { isTaskDone } from '../helpers/tasks/subtasks';

/** Asks the resource bar to open its tag picker for `detail` (a subject). */
export const OPEN_TAGS_EVENT = 'atomic-open-tags';

const getParent = (ctx: ActionContext): string | undefined =>
  ctx.resource.get(core.properties.parent) as string | undefined;

function LeaveConversationBody({ resource }: { resource: Resource }) {
  const names = useMemberNames(resource);
  const who = names.length > 0 ? names.join(', ') : 'this conversation';

  return (
    <p>
      Leave {who}? This only removes it from your list. The other members keep
      the conversation.
    </p>
  );
}

const isConversation = (ctx: ActionContext): boolean =>
  ctx.resource.getClasses().includes(conversations.classes.conversation);

// Trash membership is the direct parent only: items nested deeper in a trashed
// folder travel with it, so only the folder itself shows Restore.
const inTrash = (ctx: ActionContext): boolean =>
  !!ctx.trashFolder &&
  ctx.parent === ctx.trashFolder &&
  ctx.subject !== ctx.trashFolder;

const isDrive = (ctx: ActionContext): boolean =>
  ctx.resource.getClasses().includes(server.classes.drive);

/** Whether this may go for good. Of a drive: never the person's own one, and
 * not one that somebody else made. */
export const isDeletable = (ctx: ActionContext): boolean => {
  // Members of a conversation can't delete it, see `leave-conversation`.
  if (!ctx.canWrite || isConversation(ctx)) return false;
  if (!isDrive(ctx)) return true;

  const creator = ctx.resource.getCreatedBy();
  const me = ctx.store.getAgent()?.subject;

  return (
    !!ctx.privateDrive &&
    !sameDrive(ctx.subject, ctx.privateDrive) &&
    (!creator ||
      (!!me && canonicalizeScheme(creator) === canonicalizeScheme(me)))
  );
};

/** A drive and the Trash folder cannot be moved to the Trash. */
const isTrashable = (ctx: ActionContext): boolean => {
  if (
    isConversation(ctx) ||
    isDrive(ctx) ||
    !ctx.drive ||
    ctx.subject === ctx.drive ||
    inTrash(ctx)
  ) {
    return false;
  }

  return ctx.subject !== ctx.trashFolder;
};

/**
 * Anything you may change can be assigned: a row, a document, a message. Not a
 * conversation (sealed, its members are its people) or a property, whose
 * content is its identity.
 */
export const canAssign = (ctx: ActionContext): boolean =>
  ctx.canWrite &&
  !ctx.external &&
  !isConversation(ctx) &&
  !isContentAddressed(ctx.subject);

const assigneesOf = (ctx: ActionContext): string[] => {
  const value = ctx.resource.get(taskSchema.properties.assignees);

  return Array.isArray(value) ? (value as string[]) : [];
};

const isDoneCtx = (ctx: ActionContext): boolean =>
  isTaskDone(ctx.store, ctx.resource);

/**
 * All actions on a resource, in menu order. Ids keep the historical
 * `ContextMenuOptions` values so `showOnly` call sites and `menu-item-<id>`
 * test ids stay valid.
 */
export const resourceActions: ActionDefinition[] = [
  {
    id: 'view',
    scope: 'resource',
    section: 'action',
    label: () => 'Normal View',
    helper: () => 'Open the regular, default View.',
    keywords: ['show', 'open'],
    icon: () => <FaWindowMaximize />,
    available: ctx =>
      ctx.subject !== ctx.currentSubject ||
      !ctx.pathname.startsWith(paths.show),
    run: ctx => ctx.navigate(constructOpenURL(ctx.subject)),
  },
  {
    id: 'data',
    scope: 'resource',
    section: 'action',
    label: () => 'Data View',
    helper: () => 'View the resource and its properties in the Data View.',
    keywords: ['json', 'raw', 'properties'],
    shortcut: shortcuts.data,
    shortcutLabel: () => 'Show data view',
    icon: () => <FaCode />,
    available: ctx =>
      ctx.subject !== ctx.currentSubject ||
      !ctx.pathname.startsWith(paths.data),
    run: ctx => ctx.navigate(dataURL(ctx.subject)),
  },
  {
    id: 'run-plugin',
    scope: 'resource',
    section: 'action',
    label: () => 'Run',
    helper: () =>
      'Run this app and review what it proposes before anything is written.',
    keywords: ['plugin', 'app', 'execute', 'automation', 'import'],
    icon: () => <FaPlay />,
    available: ctx =>
      ctx.openPluginRun !== undefined &&
      ctx.pluginClass !== undefined &&
      ctx.resource.hasClasses(ctx.pluginClass),
    run: ctx => ctx.openPluginRun?.(),
  },
  {
    id: 'favorite',
    scope: 'resource',
    section: 'action',
    label: ctx =>
      ctx.isFavorite ? 'Remove from favorites' : 'Add to favorites',
    helper: () => 'Toggle whether this resource appears in your Favorites.',
    keywords: ['star', 'bookmark', 'pin'],
    icon: ctx => (ctx.isFavorite ? <FaStar /> : <FaRegStar />),
    asTool: true,
    toolName: 'favorite_resource',
    run: ctx =>
      ctx.isFavorite
        ? ctx.removeFavorite(ctx.subject)
        : ctx.addFavorite(ctx.subject),
  },
  {
    id: 'open',
    scope: 'resource',
    section: 'action',
    label: () => 'Open',
    helper: () => 'Open the resource',
    icon: () => <FaArrowUpRightFromSquare />,
    available: ctx => !!ctx.external,
    run: ctx => ctx.navigate(constructOpenURL(ctx.subject)),
  },
  {
    id: 'edit',
    scope: 'resource',
    section: 'action',
    label: () => 'Edit',
    helper: () => 'Open the edit form.',
    keywords: ['change', 'modify', 'form'],
    icon: () => <FaPencil />,
    shortcut: shortcuts.edit,
    shortcutLabel: () => 'Edit resource',
    available: ctx => ctx.canWrite,
    run: ctx => ctx.navigate(editURL(ctx.subject)),
  },
  {
    id: 'setEmoji',
    scope: 'resource',
    section: 'action',
    label: ctx =>
      (ctx.resource.get(dataBrowser.properties.emoji) ??
      ctx.resource.get(dataBrowser.properties.icon))
        ? 'Change icon'
        : 'Add icon',
    helper: () =>
      'Pick an emoji or image shown next to this resource wherever it appears.',
    keywords: [
      'emoji',
      'icon',
      'glyph',
      'smiley',
      'avatar',
      'image',
      'picture',
      'profile',
      'decorate',
    ],
    icon: () => <FaFaceSmile />,
    // Inline title buttons cover this on desktop; on touch and narrow
    // viewports the menu is the only entry point, so list it.
    searchOnly: ctx => ctx.titleAffordancesInline,
    available: ctx => ctx.canWrite && ctx.openEmojiPicker !== undefined,
    run: ctx => ctx.openEmojiPicker?.(),
  },
  {
    id: 'setCover',
    scope: 'resource',
    section: 'action',
    label: ctx =>
      (ctx.resource.get(dataBrowser.properties.coverImage) ??
      ctx.resource.get(atomicArgu.properties.coverImage))
        ? 'Change cover'
        : 'Add cover',
    helper: () =>
      'Pick an image shown as a banner at the top of this resource.',
    keywords: ['cover', 'banner', 'image', 'header', 'photo', 'decorate'],
    icon: () => <FaImage />,
    // Inline title buttons cover this on desktop; on touch and narrow
    // viewports the menu is the only entry point, so list it.
    searchOnly: ctx => ctx.titleAffordancesInline,
    available: ctx => ctx.canWrite && ctx.openCoverPicker !== undefined,
    run: ctx => ctx.openCoverPicker?.(),
  },
  {
    id: 'editAsFork',
    scope: 'resource',
    section: 'action',
    label: () => 'Edit as fork',
    helper: () =>
      'Fork this resource. The original is untouched until you merge the fork back.',
    keywords: ['fork', 'draft', 'suggest', 'propose', 'copy', 'branch'],
    icon: () => <FaCodeBranch />,
    // A Drive is a container, not content: forking one would copy its ACL and
    // its whole shape, which is meaningless as a proposed change. A Canvas keeps
    // its content in Loro stroke lists (not the `doc` container the fork seeds),
    // so forking one would lose the body — gate it off until canvas gets its own
    // fork/merge.
    available: ctx =>
      ctx.canWrite &&
      !ctx.resource.isFork &&
      !isDrive(ctx) &&
      !ctx.resource.getClasses().includes(canvas.classes.canvas) &&
      !!ctx.drive,
    run: async ctx => {
      try {
        const forksFolder = await getOrCreateForksFolder(ctx.store, ctx.drive!);
        const fork = await ctx.resource.fork(forksFolder);
        ctx.navigate(constructOpenURL(fork.subject));
      } catch (error) {
        toast.error((error as Error).message);
      }
    },
  },
  {
    id: 'mergeFork',
    scope: 'resource',
    section: 'action',
    label: () => 'Merge fork',
    helper: () =>
      'Write this fork onto the resource it was forked from, as a single commit.',
    keywords: ['merge', 'publish', 'apply', 'accept', 'fork', 'draft'],
    icon: () => <FaCodeMerge />,
    available: ctx => ctx.resource.isFork,
    run: async ctx => {
      try {
        const original = await ctx.resource.mergeIntoOriginal();
        ctx.navigate(constructOpenURL(original.subject));
      } catch (error) {
        toast.error((error as Error).message);
      }
    },
  },
  {
    id: 'openOriginal',
    scope: 'resource',
    section: 'view',
    label: () => 'Open original',
    helper: () => 'Open the resource this fork was forked from.',
    keywords: ['original', 'source', 'fork', 'draft'],
    icon: () => <FaTurnUp />,
    available: ctx => ctx.resource.isFork,
    run: ctx => {
      const original = ctx.resource.get(forks.properties.originalSubject);

      if (original) {
        ctx.navigate(constructOpenURL(original));
      }
    },
  },
  {
    id: 'newChild',
    scope: 'resource',
    section: 'action',
    label: () => 'New resource',
    helper: () => 'Create a new resource under this one.',
    keywords: ['new', 'create'],
    icon: () => <FaPlus />,
    available: ctx => ctx.canWrite,
    run: ctx => ctx.addChild(),
  },
  {
    id: 'useInCode',
    scope: 'resource',
    section: 'action',
    label: () => 'Use in code',
    helper: () =>
      'Usage instructions for how to fetch and use the resource in your code.',
    keywords: ['developer', 'snippet', 'api'],
    icon: () => <FaCode />,
    available: ctx => !!ctx.showCodeUsageDialog,
    run: ctx => ctx.showCodeUsageDialog?.(),
  },
  {
    id: 'addToChat',
    scope: 'resource',
    section: 'action',
    label: () => 'Start AI Chat',
    helper: () => 'Chat with AI about this resource',
    keywords: ['ai', 'assistant', 'context', 'chat', 'start', 'new'],
    icon: () => <AIIcon />,
    run: ctx => ctx.addToChat(),
  },
  {
    id: 'comment',
    scope: 'resource',
    section: 'action',
    label: () => 'Add a comment',
    helper: () => 'Open the comments for this resource',
    keywords: ['comments', 'discuss', 'reply'],
    icon: () => <FaComments />,
    run: ctx => ctx.openComments(),
  },
  {
    id: 'scope',
    scope: 'resource',
    section: 'action',
    label: () => 'Search children',
    helper: () => 'Search only inside this resource',
    keywords: ['find', 'filter'],
    icon: () => <FaMagnifyingGlass />,
    // The search palette, limited to this resource. It used to navigate to
    // the search page with a scope parameter that nothing there applied.
    run: ctx => openSearchOverlay(undefined, ctx.subject),
  },
  {
    id: 'tags',
    scope: 'resource',
    section: 'action',
    label: () => 'Tags',
    helper: () => 'Add or remove tags',
    keywords: ['tag', 'label'],
    icon: () => <FaTags />,
    // Only the open resource has a resource bar to show the picker in.
    available: ctx => ctx.subject === ctx.currentSubject,
    // The picker lives in the resource bar, which shows its Tags button only
    // once a resource has tags. This asks it to show the button with the
    // picker open (see NavBar's TagSelectPopoverWrapper).
    run: ctx =>
      window.dispatchEvent(
        new CustomEvent(OPEN_TAGS_EVENT, { detail: ctx.subject }),
      ),
  },
  {
    id: 'share',
    scope: 'resource',
    section: 'action',
    label: () => 'Share',
    helper: () => 'Invite people and manage who has access.',
    keywords: ['share', 'access', 'rights', 'invite'],
    icon: () => <FaShare />,
    asTool: true,
    toolName: 'open_share_settings',
    run: ctx => openShareDialog(ctx.subject),
  },
  {
    id: 'assign',
    scope: 'resource',
    section: 'action',
    label: () => 'Assign…',
    helper: () =>
      'Make someone responsible for this. It shows up in their My tasks.',
    keywords: ['assignee', 'task', 'todo', 'responsible', 'delegate', 'owner'],
    icon: () => <FaUserPlus />,
    available: canAssign,
    run: ctx => openAssignDialog(ctx.subject),
  },
  {
    id: 'assignMe',
    scope: 'resource',
    section: 'action',
    label: () => 'Assign to me',
    helper: () => 'Add yourself to the assignees. It shows up in My tasks.',
    keywords: ['assign', 'task', 'todo', 'mine', 'take'],
    icon: () => <FaUserCheck />,
    available: ctx => {
      const me = ctx.store.getAgent()?.subject;

      return canAssign(ctx) && !!me && !includesAgent(assigneesOf(ctx), me);
    },
    run: async ctx => {
      const me = ctx.store.getAgent()?.subject;

      if (me) {
        await assignAgent(ctx.resource, taskSchema.properties.assignees, me);
      }
    },
  },
  {
    id: 'markDone',
    scope: 'resource',
    section: 'action',
    label: ctx => (isDoneCtx(ctx) ? 'Reopen' : 'Mark done'),
    helper: ctx =>
      isDoneCtx(ctx)
        ? 'Mark this as not done, so it is open again in My tasks.'
        : 'Move this task to Done in My tasks.',
    keywords: [
      'done',
      'complete',
      'finish',
      'close',
      'check',
      'reopen',
      'task',
    ],
    icon: ctx => (isDoneCtx(ctx) ? <FaRotateLeft /> : <FaCheck />),
    // Only something assigned has anyone to finish it.
    available: ctx => canAssign(ctx) && assigneesOf(ctx).length > 0,
    run: ctx => setDone(ctx.resource, !isDoneCtx(ctx), ctx.store),
  },
  {
    id: 'copyLink',
    scope: 'resource',
    section: 'action',
    label: () => 'Copy link',
    helper: () => 'Copy the link to this resource.',
    keywords: ['copy', 'link', 'url', 'subject'],
    icon: () => <FaLink />,
    run: async ctx => {
      try {
        await navigator.clipboard.writeText(ctx.subject);
        toast.success('Link copied to clipboard');
      } catch (error) {
        toast.error((error as Error).message);
      }
    },
  },
  {
    id: 'history',
    scope: 'resource',
    section: 'action',
    label: () => 'History',
    helper: () => 'Show the history of this resource',
    keywords: ['versions', 'changes', 'undo'],
    icon: () => <FaClock />,
    asTool: true,
    toolName: 'show_history',
    run: ctx => ctx.navigate(historyURL(ctx.subject)),
  },
  {
    id: 'space-usage',
    scope: 'resource',
    section: 'action',
    label: () => 'Space usage',
    helper: () => 'See how much space this resource and what is in it take up.',
    keywords: ['storage', 'size', 'space', 'disk', 'bytes', 'quota'],
    icon: () => <FaChartPie />,
    run: ctx =>
      ctx.navigate(`${paths.storage}?at=${encodeURIComponent(ctx.subject)}`),
  },
  {
    id: 'parent',
    scope: 'resource',
    section: 'action',
    label: () => 'Go to parent',
    helper: () => 'Open the parent of this resource.',
    keywords: ['up', 'back', 'enclosing', 'folder'],
    icon: () => <FaTurnUp />,
    shortcut: shortcuts.parent,
    shortcutLabel: () => 'Go to parent',
    // Not just `!!getParent`: a stub after goBack can lack `parent` while
    // the table is already on screen. Dropping the action there ate Cmd+Up.
    // Drives have no parent — hide it once we know that's what this is.
    available: ctx => !!getParent(ctx) || !isDrive(ctx),
    run: async ctx => {
      let parent = getParent(ctx);

      if (!parent) {
        const resource = await ctx.store.getResource(ctx.subject);
        parent = resource.get(core.properties.parent) as string | undefined;
      }

      if (parent) {
        ctx.navigate(constructOpenURL(parent));
      }
    },
  },
  {
    id: 'move',
    scope: 'resource',
    section: 'action',
    label: () => 'Move...',
    helper: () => 'Move this resource to another parent.',
    keywords: ['move', 'parent', 'folder', 'relocate', 'reparent'],
    icon: () => <FaFolderTree />,
    // Drives have no parent and a property's parent is part of its id.
    available: ctx =>
      ctx.canWrite &&
      ctx.openMoveDialog !== undefined &&
      !isContentAddressed(ctx.subject) &&
      !isDrive(ctx),
    run: ctx => ctx.openMoveDialog?.(),
  },
  {
    id: 'import',
    scope: 'resource',
    section: 'action',
    label: () => 'Import',
    helper: () => 'Import Atomic Data to this resource',
    keywords: ['upload', 'json'],
    icon: () => <FaDownload />,
    available: ctx => ctx.canWrite,
    run: ctx => ctx.navigate(importerURL(ctx.subject)),
  },
  {
    id: 'restore',
    scope: 'resource',
    section: 'action',
    label: () => 'Restore',
    helper: () => 'Move this resource out of the Trash, back to where it was.',
    keywords: ['trash', 'undelete', 'recover'],
    icon: () => <FaTrashCanArrowUp />,
    available: ctx => ctx.canWrite && inTrash(ctx),
    run: async ctx => {
      if (ctx.drive) {
        await ctx.store.restore(ctx.subject, ctx.drive);
      }
    },
  },
  {
    id: 'leave-conversation',
    scope: 'resource',
    section: 'action',
    label: () => 'Leave conversation',
    helper: () => 'Remove this conversation from your list.',
    keywords: ['remove', 'delete', 'hide', 'message'],
    icon: () => <FaArrowRightFromBracket />,
    available: isConversation,
    danger: true,
    dangerLabel: () => 'Confirm Leave',
    confirmation: {
      title: () => 'Leave conversation',
      confirmLabel: () => 'Leave',
      body: ctx => <LeaveConversationBody resource={ctx.resource} />,
    },
    run: async ctx => {
      try {
        await leaveConversation(ctx.store, ctx.subject);

        if (ctx.currentSubject === ctx.subject) ctx.navigate('/');
      } catch (error) {
        ctx.store.notifyError(error);
      }
    },
  },
  {
    id: 'trash',
    scope: 'resource',
    section: 'action',
    label: () => 'Move to Trash',
    helper: () => 'Move this resource to the Trash. You can restore it later.',
    keywords: ['delete', 'remove', 'trash'],
    icon: () => <FaTrash />,
    available: ctx => ctx.canWrite && isTrashable(ctx),
    run: async ctx => {
      const parent = getParent(ctx);

      try {
        if (
          !ctx.drive ||
          !(await moveToTrash(ctx.store, ctx.subject, ctx.drive))
        ) {
          return;
        }

        ctx.onAfterDelete?.();
        toast.success('Moved to Trash');

        if (ctx.currentSubject === ctx.subject) {
          ctx.navigate(parent ? constructOpenURL(parent) : '/');
        }
      } catch (error) {
        toast.error(
          `Could not move to Trash: ${error instanceof Error ? error.message : 'unknown error'}`,
        );
      }
    },
  },
  {
    id: 'delete',
    scope: 'resource',
    section: 'action',
    label: () => 'Delete permanently',
    helper: () => 'Delete this resource permanently. This cannot be undone.',
    keywords: ['remove', 'destroy'],
    icon: () => <FaTrash />,
    available: ctx => isDeletable(ctx) && !isTrashable(ctx),
    danger: true,
    dangerLabel: () => 'Confirm Delete',
    confirmation: {
      title: () => 'Delete resource',
      confirmLabel: () => 'Delete permanently',
      body: ctx => (
        <p>
          Are you sure you want to delete {ctx.resource.title || ctx.subject}?
        </p>
      ),
    },
    run: async ctx => {
      const parent = getParent(ctx);

      try {
        await ctx.resource.destroy();

        if (ctx.drive) {
          removeRecentResource(
            ctx.store.getAgent()?.subject,
            ctx.drive,
            ctx.subject,
          );
        }

        ctx.onAfterDelete?.();

        if (ctx.currentSubject === ctx.subject) {
          ctx.navigate(parent ? constructOpenURL(parent) : '/');
        }
      } catch (error) {
        // A failed delete is the one that most needs saying so: `destroy()`
        // removes the resource locally at once and queues the signed destroy
        // in the outbox, so when the server refuses it the row is already gone
        // from the tree while the server still has it — the only thing
        // distinguishing "deleted" from "refused" is this message (the entry
        // stays queued and is retried / parked by the outbox). It used to read
        // `(error as Error).message`, which is
        // `undefined` for anything thrown that isn't an Error — an empty toast,
        // i.e. a delete that silently did nothing.
        const detail =
          error instanceof Error && error.message
            ? error.message
            : typeof error === 'string' && error
              ? error
              : 'unknown error';

        console.error('[delete] destroy failed for', ctx.subject, error);
        toast.error(`Could not delete: ${detail}`);
      }
    },
  },
  {
    id: 'reload',
    scope: 'resource',
    section: 'maintenance',
    label: () => 'Reload resource',
    helper: () =>
      'Fetch this resource from the server again, replacing the local copy.',
    keywords: ['refresh', 'refetch', 'sync', 'stale'],
    icon: () => <FaRotateRight />,
    // Only for the resource in view: reloading is a debugging aid for the page
    // you are looking at, not something to offer on every sidebar row.
    available: ctx => ctx.subject === ctx.currentSubject,
    searchOnly: true,
    run: async ctx => {
      // HTTP, not the WebSocket (which may serve a cached or delta answer),
      // and the local Loro doc is replaced by the server's.
      await ctx.store.fetchResourceFromServer(ctx.subject, {
        forceOverride: true,
        noWebSocket: true,
      });
    },
  },
];
