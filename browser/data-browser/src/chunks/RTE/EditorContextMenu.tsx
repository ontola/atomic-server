import { useRef, useState } from 'react';
import type { Editor } from '@tiptap/react';
import { TextSelection } from '@tiptap/pm/state';
import { isAllowedUri } from '@tiptap/extension-link';
import {
  isAtomicIdentifier,
  useCurrentAgent,
  useStore,
  type Resource,
} from '@tomic/react';
import {
  FaArrowUpRightFromSquare,
  FaComment,
  FaCopy,
  FaLink,
  FaLinkSlash,
  FaListCheck,
  FaPaste,
  FaPencil,
  FaRegClipboard,
  FaScissors,
  FaTextSlash,
  FaTrash,
  FaUserPlus,
} from 'react-icons/fa6';
import toast from 'react-hot-toast';
import {
  DIVIDER,
  DropdownMenu,
  type DropdownItem,
} from '@tomic/resource-ui/components/Dropdown/index';
import { AutoOpenTrigger } from '@tomic/ui/components/Dropdown/AutoOpenTrigger';
import { BUBBLE_MENU_KEY } from '@tomic/resource-ui/chunks/RTE/BubbleMenu';
import { useTipTapEditor } from '@tomic/resource-ui/chunks/RTE/TiptapContext';
import { addIf } from '@tomic/resource-ui/helpers/addIf';
import { AIIcon } from '@tomic/resource-ui/components/AI/AIIcon';
import { newContextItem, useAISidebar } from '@components/AI/AISidebarContext';
import { useAISettings } from '@components/AI/AISettingsContext';
import { commentDraftKey } from '@components/CommentsPanel/CommentsPanelContainer';
import { useRightPanel } from '@components/RightPanel/RightPanelContext';
import type {
  AIAtomicResourceMessageContext,
  AIQuoteMessageContext,
} from '@chunks/AI/types';
import { shortcuts } from '../../actions/shortcuts';
import { isEmbedded } from '../../helpers/embedMode';
import { constructOpenURL } from '../../helpers/navigation';
import { useCurrentSubject } from '../../helpers/useCurrentSubject';
import { useNavigateWithTransition } from '../../hooks/useNavigateWithTransition';
import { addToDraft } from '../../views/ChatRoom/ChatRoomView';
import { docTaskHandlers } from './DocTasks/handlers';
import { copyOrCut, paste } from './editorClipboard';
import {
  assignLine,
  createTasks,
  describeTarget,
  linkRange,
  type EditorTarget,
} from './editorTarget';
import { FullBubbleMenu } from './FullBubbleMenu';

interface OpenMenu {
  id: string;
  point: { x: number; y: number };
  target: EditorTarget;
}

/** Parts of the text that have a menu or fields of their own. */
const OWN_MENU =
  '[contenteditable="false"], input, textarea, select, button, img';

/** Opens the menu on a right-click, or on the keyboard's menu key. */
export function useEditorContextMenu(editor: Editor) {
  const store = useStore();
  const [contextMenu, setContextMenu] = useState<OpenMenu>();
  // What came last: Safari does not say what kind of pointer opens a menu.
  const pointer = useRef<string>(undefined);

  const onContextMenu = (event: React.MouseEvent) => {
    const pointerType = pointer.current;
    pointer.current = undefined;
    const { view } = editor;
    const clicked = event.target as Element;
    const own = clicked.closest(OWN_MENU);

    if (
      event.defaultPrevented ||
      !view.dom.contains(clicked) ||
      (own && own !== view.dom) ||
      // A long press selects text, with the phone's own menu for it.
      pointerType === 'touch' ||
      // Shift asks for the browser's menu: only it has spelling suggestions.
      (pointerType && event.shiftKey)
    )
      return;

    event.preventDefault();

    const { doc, selection } = view.state;
    const at = pointerType
      ? view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos
      : undefined;
    const tr = view.state.tr.setMeta(BUBBLE_MENU_KEY, 'hide');

    if (
      at !== undefined &&
      (selection.empty || at < selection.from || at > selection.to)
    )
      tr.setSelection(TextSelection.near(doc.resolve(at)));

    view.dispatch(tr);
    // On a Mac the browser selects the word under the pointer. This puts the
    // selection of the editor back.
    view.focus();
    const caret = view.coordsAtPos(view.state.selection.head);

    setContextMenu({
      id: crypto.randomUUID(),
      point: pointerType
        ? { x: event.clientX, y: event.clientY }
        : { x: caret.left, y: caret.bottom },
      target: describeTarget(editor, task => store.isDestroyed(task)),
    });
  };

  return {
    contextMenu,
    closeContextMenu: () => setContextMenu(undefined),
    contextMenuTrigger: {
      onContextMenu,
      onPointerDownCapture: (event: React.PointerEvent) => {
        pointer.current = event.pointerType;
      },
      onKeyDownCapture: () => {
        pointer.current = undefined;
      },
    },
  };
}

/** The link form hangs on the bubble menu, so that has to be there first.
 *
 *  Not inside the component: the React Compiler would read `editor.commands`
 *  during render to see whether it changed. TipTap can destroy the editor
 *  while a first render is under way, and then that getter throws. */
function showBubbleMenuForLink(editor: Editor) {
  const range = linkRange(editor.state);
  if (range) editor.commands.setTextSelection(range);

  for (const meta of ['show', 'updatePosition'])
    editor.view.dispatch(editor.state.tr.setMeta(BUBBLE_MENU_KEY, meta));
}

interface EditorContextMenuProps {
  menu: OpenMenu | undefined;
  onClose: () => void;
  resource: Resource;
  canWrite: boolean;
}

/** The right-click menu of a document. The bubble menu makes way for it, and
 *  lends it its link form. */
export function EditorContextMenu({
  menu,
  onClose,
  resource,
  canWrite,
}: EditorContextMenuProps): React.JSX.Element {
  const editor = useTipTapEditor();
  const [linkFormOpen, setLinkFormOpen] = useState(false);
  const items = useEditorMenuItems(menu?.target, resource, canWrite, () => {
    showBubbleMenuForLink(editor);
    setLinkFormOpen(true);
  });

  return (
    <>
      <FullBubbleMenu
        hidden={!!menu}
        linkMenuOpen={linkFormOpen}
        onLinkMenuOpenChange={setLinkFormOpen}
      />
      {menu && (
        <DropdownMenu
          key={menu.id}
          items={items}
          Trigger={AutoOpenTrigger}
          // A filter field would take the highlight off the selected text.
          searchable={false}
          anchorPoint={menu.point}
          bindActive={active => {
            if (active) return;
            onClose();
            editor.view.focus();
          }}
        />
      )}
    </>
  );
}

export function useEditorMenuItems(
  target: EditorTarget | undefined,
  resource: Resource,
  canWrite: boolean,
  openLinkForm: () => void,
): DropdownItem[] {
  const editor = useTipTapEditor();
  const store = useStore();
  const [agent] = useCurrentAgent();
  const [currentSubject] = useCurrentSubject();
  const navigate = useNavigateWithTransition();
  const { setPanelOpen } = useRightPanel();
  const { enableAI } = useAISettings();
  const { setContextItems, setIsOpen: setAIOpen } = useAISidebar();

  if (!target) return [];

  const { subject } = resource;
  const { hasSelection, text, href, newTasks, task } = target;
  const me = agent?.subject;
  // The page in the Flutter app has no panels.
  const hasPanels = !isEmbedded();

  const askAI = () => {
    setContextItems(items => [
      ...items.filter(
        item => item.type !== 'atomic-resource' || item.subject !== subject,
      ),
      newContextItem<AIAtomicResourceMessageContext>({
        type: 'atomic-resource',
        subject,
      }),
      ...addIf(
        !!text,
        newContextItem<AIQuoteMessageContext>({ type: 'quote', subject, text }),
      ),
    ]);
    setAIOpen(true);
  };

  const comment = () => {
    // Two spaces keep the line breaks of the quote.
    if (text)
      addToDraft(
        commentDraftKey(me, subject),
        `> ${text.replaceAll('\n', '  \n> ')}\n\n`,
      );
    setPanelOpen(
      'comments',
      true,
      subject === currentSubject ? undefined : subject,
    );
  };

  const openLink = () => {
    if (!href) return;
    if (isAtomicIdentifier(href)) navigate(constructOpenURL(href));
    else window.open(href, '_blank', 'noopener,noreferrer');
  };

  const copyLink = () => {
    navigator.clipboard
      .writeText(href ?? '')
      .then(() => toast.success('Link copied to clipboard'))
      .catch((error: Error) => toast.error(error.message));
  };

  const removeLink = () => {
    const range = linkRange(editor.state);
    if (!range) return;
    editor.view.dispatch(
      editor.state.tr.removeMark(
        range.from,
        range.to,
        editor.schema.marks.link,
      ),
    );
  };

  const groups: DropdownItem[][] = [
    [
      ...addIf(hasSelection && canWrite, {
        id: 'cut',
        label: 'Cut',
        icon: <FaScissors />,
        shortcut: shortcuts.cut,
        onClick: () => copyOrCut(editor.view, 'cut'),
      }),
      ...addIf(hasSelection, {
        id: 'copy',
        label: 'Copy',
        icon: <FaCopy />,
        shortcut: shortcuts.copy,
        onClick: () => copyOrCut(editor.view, 'copy'),
      }),
      ...addIf(
        canWrite,
        {
          id: 'paste',
          label: 'Paste',
          icon: <FaPaste />,
          shortcut: shortcuts.paste,
          onClick: () => void paste(editor.view),
        },
        {
          id: 'paste-plain',
          label: 'Paste without formatting',
          icon: <FaRegClipboard />,
          shortcut: hasPlainPasteShortcut() ? shortcuts.pastePlain : undefined,
          onClick: () => void paste(editor.view, true),
        },
      ),
      ...addIf(hasSelection && canWrite, {
        id: 'delete',
        label: /* @wc-include */ 'Delete',
        icon: <FaTrash />,
        onClick: () => editor.commands.deleteSelection(),
      }),
    ],
    [
      ...addIf(hasPanels && enableAI, {
        id: 'ask-ai',
        label: 'Ask AI…',
        icon: <AIIcon />,
        onClick: askAI,
      }),
      ...addIf(hasPanels && !!me, {
        id: 'comment',
        label: 'Comment',
        icon: <FaComment />,
        onClick: comment,
      }),
    ],
    canWrite && me
      ? [
          ...addIf(newTasks > 0, {
            id: 'create-task',
            label: newTasks > 1 ? `Create ${newTasks} tasks` : 'Create task',
            helper: 'Assigned to you, so you find it in My tasks',
            icon: <FaListCheck />,
            onClick: () =>
              void createTasks(editor, me, subjectOfTask =>
                store.isDestroyed(subjectOfTask),
              ),
          }),
          ...addIf(!!task, {
            id: 'open-task',
            label: 'Open task',
            icon: <FaArrowUpRightFromSquare />,
            onClick: () => docTaskHandlers(editor)?.openTask(task!),
          }),
          ...addIf(target.canAssign, {
            id: 'assign',
            label: 'Assign…',
            icon: <FaUserPlus />,
            shortcut: shortcuts.menu,
            onClick: () => assignLine(editor),
          }),
        ]
      : [],
    [
      // Someone else's document may hold a `javascript:` link.
      ...addIf(!!href && (isAtomicIdentifier(href) || !!isAllowedUri(href)), {
        id: 'open-link',
        label: 'Open link',
        icon: <FaArrowUpRightFromSquare />,
        onClick: openLink,
      }),
      ...addIf(!!href, {
        id: 'copy-link',
        label: 'Copy link',
        icon: <FaLink />,
        onClick: copyLink,
      }),
      ...addIf(
        canWrite && !!href,
        {
          id: 'edit-link',
          label: 'Edit link',
          icon: <FaPencil />,
          onClick: openLinkForm,
        },
        {
          id: 'remove-link',
          label: 'Remove link',
          icon: <FaLinkSlash />,
          onClick: removeLink,
        },
      ),
      ...addIf(canWrite && hasSelection && !href && target.canLink, {
        id: 'add-link',
        label: 'Add link',
        icon: <FaLink />,
        onClick: openLinkForm,
      }),
      ...addIf(canWrite && hasSelection, {
        id: 'clear-formatting',
        label: 'Clear formatting',
        icon: <FaTextSlash />,
        onClick: () => editor.commands.unsetAllMarks(),
      }),
    ],
  ];

  return groups
    .filter(group => group.length > 0)
    .flatMap((group, i) => [...addIf(i > 0, DIVIDER), ...group]);
}

/** Not in Safari and the Mac app, where ⇧⌘V does nothing. */
const hasPlainPasteShortcut = () =>
  !/AppleWebKit(?!.*Chrom)/.test(navigator.userAgent);
