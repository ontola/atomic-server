import { EditorContent, useEditor, type Editor } from '@tiptap/react';
import { Extension, type EditorOptions } from '@tiptap/core';
import {
  LoroSyncPlugin,
  LoroUndoPlugin,
  LoroEphemeralCursorPlugin,
  redo as loroRedo,
  undo as loroUndo,
  type LoroDocType,
} from 'loro-prosemirror';
import { TaskList } from '@tiptap/extension-list';
import { AssignableTaskItem } from '@tomic/resource-ui/chunks/RTE/assignableTaskItem';
import { TextStyle } from '@tiptap/extension-text-style';
import { TableKit } from '@tiptap/extension-table';
import {
  ResourceNode,
  ResourceNodeInline,
} from '@tomic/resource-ui/chunks/RTE/ResourceExtension/ResourceNode';
import DragHandle from '@tiptap/extension-drag-handle-react';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { TiptapContextProvider } from '@tomic/resource-ui/chunks/RTE/TiptapContext';
import {
  SlashCommands,
  buildSuggestion,
} from '@tomic/resource-ui/chunks/RTE/SlashMenu/CommandsExtension';
import {
  ResourceCommands,
  buildResourceSuggestion,
} from './ResourceExtension/ResourceExtention';
import type { LoroDoc } from 'loro-crdt';
import {
  core,
  dataBrowser,
  taskSchema,
  useCanWrite,
  useDebouncedSave,
  useResource,
  useStore,
  type Core,
  type Resource,
  type Server,
} from '@tomic/react';
import { EditorEvents } from '@tomic/resource-ui/chunks/RTE/EditorEvents';
import { useLoroSync } from './useLoroSync';
import {
  initEmptyLoroBody,
  LoroWriteGuard,
  LoroWriteRight,
} from './loroWriteGuard';
import { colorForAgent } from '@tomic/resource-ui/components/Presence/AgentAvatar';
import { EditorWrapperBase } from '@tomic/resource-ui/chunks/RTE/EditorWrapperBase';
import styled, { useTheme } from 'styled-components';
import { useSettings } from '@helpers/AppSettings';
import { useResourceUIHost } from '@tomic/resource-ui/ResourceUIHost';
import { constructURL } from '../../helpers/navigation';
import { onboardingTaskId } from '../../helpers/tasks/onboardingBoard';
import { paths } from '../../routes/paths';
import { EditorContextMenu, useEditorContextMenu } from './EditorContextMenu';
import { FormattingToolbar } from './FormattingToolbar';
import { IsInRTEContex } from '@tomic/resource-ui/hooks/useIsInRTE';
import {
  FaCircleInfo,
  FaGripVertical,
  FaLink,
  FaTable,
  FaUserCheck,
  FaUserPlus,
} from 'react-icons/fa6';
import { useUpload } from '@tomic/resource-ui/hooks/useUpload';
import FileHandler from '@tiptap/extension-file-handler';
import { supportedImageTypes } from '@tomic/resource-ui/views/File/fileTypeUtils';
import type { SuggestionItem } from '@tomic/resource-ui/chunks/RTE/types';
import { useNewResourceUI } from '@components/forms/NewForm/useNewResourceUI';
import toast from 'react-hot-toast';
import { Row } from '@tomic/ui/components/Row';
import { Button } from '@tomic/ui/components/Button';
import { FloatingHint } from '@tomic/resource-ui/chunks/RTE/FloatingHint';
import { useCustomBodyColor } from '@hooks/useCustomBodyColor';
import { getDocumentCollaborationCoreExtensions } from '@tomic/resource-ui/chunks/RTE/documentCollaborationExtensions';
import { useAIChanges } from '@tomic/resource-ui/components/AIChangesContext';
import { ComparePlugin } from './comparePlugin';
import { registerCollaborativeDocumentEditor } from './collaborativeDocumentEditorRegistry';
import {
  createDocumentUndoViewManager,
  getDocumentUndoSessionGeneration,
  getDocumentUndoManager,
  subscribeDocumentUndoSession,
} from './documentUndoSession';
import {
  DocTasks,
  ensureAssignableItem,
  startDocAssign,
} from './DocTasks/docTasksExtension';
import {
  checkDocTask,
  DocTaskHandlersRef,
  type AssignableItem,
} from './DocTasks/handlers';
import { useFocusedDocItem } from './DocTasks/useFocusedDocItem';
import { assignDocItem } from './DocTasks/assignment';
import { DocTaskGoneError, followDocItem } from '../../helpers/tasks/docTask';
import { assignAgent } from '@tomic/resource-ui/components/forms/ValueForm/AssignMeButton';
import { openAssignDialog } from '../../components/Assign/assignDialogState';

export type CollaborativeEditorProps = {
  placeholder?: string;
  /** Part of another page: as tall as its text, without a background. */
  embedded?: boolean;
  doc: LoroDoc;
  resource: Resource;
  property: string;
  id?: string;
  onBlur?: () => void;
  /** Show the (hideable) formatting toolbar above the text. */
  toolbar?: boolean;
};

const UNDO_KEYS = 'Mod-z';
const REDO_KEYS = 'Mod-Shift-z';
const REDO_WINDOWS_KEYS = 'Mod-y';

// Tiptap sets the DOM attributes at creation. Update them together with
// editability when permissions arrive, without remounting or emitting a save.
function editorAccess(
  editable: boolean,
  id?: string,
  placeholder?: string,
): Pick<EditorOptions, 'editable' | 'editorProps'> {
  return {
    editable,
    editorProps: {
      attributes: {
        ...(id && { id }),
        role: 'textbox',
        'aria-label': 'Rich Text Editor',
        'aria-multiline': 'true',
        'aria-readonly': String(!editable),
        spellcheck: 'true',
        ...(editable && {
          'data-placeholder': placeholder ?? 'Click to focus document…',
        }),
      },
    },
  };
}

export default function CollaborativeEditor({
  placeholder,
  embedded = false,
  doc,
  id,
  resource,
  onBlur,
  toolbar = false,
}: CollaborativeEditorProps): React.JSX.Element {
  const store = useStore();
  const undoSessionGeneration = useSyncExternalStore(
    listener => subscribeDocumentUndoSession(store, listener),
    () => getDocumentUndoSessionGeneration(store),
    () => getDocumentUndoSessionGeneration(store),
  );
  const undoManager = getDocumentUndoManager(store, doc);
  const showNewResourceUI = useNewResourceUI();
  const [save] = useDebouncedSave(resource, 500);
  const { agent, drive } = useSettings();
  const { openTaskGuide, navigateWithTransition } = useResourceUIHost();
  // Same deterministic per-agent color as the presence avatars, so a
  // user's cursor and their avatar match everywhere.
  const color = agent?.subject ? colorForAgent(agent.subject) : '#70d6ff';
  const agentResource = useResource<Core.Agent>(agent?.subject);
  const { upload } = useUpload(resource);
  const ephemeralStore = useLoroSync(resource, doc, !!agent?.subject);
  const canWrite = useCanWrite(resource);
  const [editorReady, setEditorReady] = useState(false);
  const [writeRight] = useState(() => new LoroWriteRight());

  // Read by the `docTasks` extension when something happens; the editor is
  // built once, these change with the component.
  const [docTaskHandlers] = useState(() => new DocTaskHandlersRef());
  useEffect(() => {
    // A task that was deleted for good is replaced by a new one.
    const liveTask = ({ task }: AssignableItem) =>
      task && !store.isDestroyed(task) ? task : undefined;
    const assignNew = (target: Editor, item: AssignableItem, person: string) =>
      assignDocItem(target, store, resource.subject, item.itemId, person);

    docTaskHandlers.set({
      // The Assign dialog: for an assigned item, its task gets someone
      // added; for a new one, the item gets a task.
      assign: (target, item) => {
        const task = liveTask(item);

        if (task) openAssignDialog(task);
        else
          openAssignDialog(resource.subject, assignee =>
            assignNew(target, item, assignee),
          );
      },
      assignTo: (target, item, person) => {
        const task = liveTask(item);

        return (
          task
            ? store
                .getResource(task)
                .then(r =>
                  assignAgent(r, taskSchema.properties.assignees, person),
                )
            : assignNew(target, item, person)
        ).catch(error => store.notifyError(error as Error));
      },
      opens: task =>
        !!onboardingTaskId(
          store.getResourceLoading(task).get(core.properties.localId),
        ),
      open: task => {
        // What has no place of its own is done in the task bar, above this.
        if (!openTaskGuide?.(store.getResourceLoading(task)))
          void navigateWithTransition(
            constructURL(paths.show, { subject: resource.subject, task }),
          );
      },
      openTask: task =>
        void navigateWithTransition(
          constructURL(paths.show, { subject: task }),
        ),
      assignmentMoved: (task, present, text) => {
        followDocItem(store, task, present, text).catch(error => {
          if (error instanceof DocTaskGoneError) {
            toast.error(
              'This assignment was deleted for good. Assign the item again.',
            );
          } else {
            store.notifyError(error as Error);
          }
        });
      },
      checkedChanged: (target, task, checked) => {
        checkDocTask(store, target, task, checked).catch(error =>
          store.notifyError(error as Error),
        );
      },
    });
  });

  const { oldDocumentSnapshots, hasAIChanges } = useAIChanges();
  const comparisonBaseline = oldDocumentSnapshots[resource.subject];

  const theme = useTheme();
  useCustomBodyColor(theme.colors.bg);

  const uploadAndInsertImage = async (
    currentEditor: Editor,
    files: File[],
    pos: number,
  ) => {
    const subjects = await upload(files);

    for (const imageSubject of subjects) {
      const image = await store.getResource<Server.File>(imageSubject);

      currentEditor.commands.insertContentAt(pos, {
        type: 'image',
        attrs: { src: image.props.downloadUrl },
      });
    }
  };

  const editor = useEditor(
    {
      extensions: [
        ...getDocumentCollaborationCoreExtensions({
          uploadImage: upload,
        }),
        // NOTE: @tiptap/extension-placeholder was removed — its empty-node
        // decoration formed a DecorationGroup with loro-prosemirror's cursor
        // plugin that crashes prosemirror-view@1.41 (`DecorationGroup.eq` on a
        // null member). The placeholder is now rendered with CSS instead (see
        // `data-placeholder` in editorProps + StyledEditorWrapper below).
        ComparePlugin.configure({
          comparisonContent: '',
          classAdded: 'diff-added',
          classRemoved: 'diff-removed',
          classRemovedNode: 'diff-removed-node',
        }),
        SlashCommands.configure({
          suggestion: buildSuggestion(document.body, [
            {
              title: 'Note',
              id: 'note',
              icon: FaCircleInfo,
              command: ({ range, editor: internalEditor }) => {
                internalEditor
                  .chain()
                  .focus()
                  .deleteRange(range)
                  .toggleNote()
                  .run();
              },
            },
            {
              title: 'Assign',
              id: 'assign',
              icon: FaUserPlus,
              command: ({ range, editor: internalEditor }) => {
                internalEditor.chain().focus().deleteRange(range).run();
                startDocAssign(internalEditor);
              },
            },
            {
              title: 'Assign to me',
              id: 'assign-me',
              icon: FaUserCheck,
              command: ({ range, editor: internalEditor }) => {
                internalEditor.chain().focus().deleteRange(range).run();
                const item = ensureAssignableItem(internalEditor);
                const me = store.getAgent()?.subject;
                if (item && me)
                  docTaskHandlers.current?.assignTo(internalEditor, item, me);
              },
            },
            {
              title: 'Resource',
              id: 'resource',
              icon: FaLink,
              command: ({ range, editor: internalEditor }) =>
                internalEditor
                  .chain()
                  .focus()
                  .deleteRange(range)
                  .insertContent('@')
                  .run(),
            } as SuggestionItem,
            {
              title: 'Data Table',
              id: 'data-table',
              icon: FaTable,
              command: ({ range, editor: internalEditor }) => {
                showNewResourceUI(dataBrowser.classes.table, resource.subject, {
                  skipNavigation: true,
                  onCreated: table => {
                    internalEditor
                      .chain()
                      .focus()
                      .deleteRange(range)
                      .setResource({ subject: table.subject })
                      .run();
                  },
                });
              },
            },
          ]),
        }),
        ResourceCommands.configure({
          suggestion: buildResourceSuggestion(
            document.body,
            store,
            drive,
            resource.subject,
          ),
        }),
        ResourceNode.configure({
          store,
        }),
        ResourceNodeInline.configure({
          store,
        }),
        Extension.create({
          name: 'loroSync',
          addProseMirrorPlugins() {
            return [
              // A reader opening a page nobody opened yet must not write its
              // first, empty body (#3405).
              LoroWriteGuard(writeRight),
              LoroSyncPlugin({ doc: doc as unknown as LoroDocType }),
              LoroUndoPlugin({
                doc: doc as unknown as LoroDocType,
                undoManager: createDocumentUndoViewManager(
                  undoManager,
                  () =>
                    getDocumentUndoSessionGeneration(store) ===
                    undoSessionGeneration,
                ),
              }),
              LoroEphemeralCursorPlugin(ephemeralStore, {
                user: agentResource
                  ? {
                      name: agentResource.props.name ?? 'Untitled Agent',
                      color,
                    }
                  : undefined,
              }),
            ];
          },
          // `LoroUndoPlugin` exposes the undo manager + ProseMirror
          // `undo` / `redo` commands but does NOT register any
          // keybindings. With `StarterKit`'s `undoRedo: false` above (we
          // disable it because Loro is supposed to own undo history),
          // `Mod-z` / `Mod-Shift-z` end up unhandled and the browser's
          // native page-undo fires instead. Wire the commands here.
          addKeyboardShortcuts() {
            const exec =
              (cmd: typeof loroUndo) =>
              ({ editor: e }: { editor: Editor }) =>
                cmd(e.state, e.view.dispatch.bind(e.view));

            return {
              [UNDO_KEYS]: exec(loroUndo),
              [REDO_KEYS]: exec(loroRedo),
              // Common Windows redo binding kept in sync.
              [REDO_WINDOWS_KEYS]: exec(loroRedo),
            };
          },
        }),
        TaskList,
        AssignableTaskItem.configure({
          nested: true,
        }),
        DocTasks.configure({ handlers: docTaskHandlers }),
        TextStyle,
        TableKit,
        FileHandler.configure({
          allowedMimeTypes: Array.from(supportedImageTypes),
          onDrop: (currentEditor, files, pos) => {
            uploadAndInsertImage(currentEditor, files, pos);
          },
          onPaste: (currentEditor, files, htmlContent) => {
            if (htmlContent) {
              // if there is htmlContent, stop manual insertion & let other extensions handle insertion via inputRule
              // you could extract the pasted file from this url string and upload it to a server for example

              return false;
            }

            uploadAndInsertImage(
              currentEditor,
              files,
              currentEditor.state.selection.anchor,
            );
          },
        }),
      ],
      ...editorAccess(canWrite, id, placeholder),
      enableContentCheck: true,
      onBlur,
      onContentError({ editor: currentEditor, error, disableCollaboration }) {
        // Removes the collaboration extension.
        disableCollaboration();

        currentEditor.setOptions(editorAccess(false, id, placeholder));

        console.error(error);
        // Maybe show a notification to the user that they need to refresh the app
        toast.error(
          <Row wrapItems>
            There was an error in the editor, please refresh the page to
            continue.{' '}
            <Button subtle onClick={() => window.location.reload()}>
              Refresh
            </Button>
          </Row>,
          { duration: Infinity },
        );
      },
    },
    // Keep canWrite OUT of the deps. useEditor with canWrite in deps will
    // destroy + recreate the editor every time the permission check flips
    // (initial false → async true). The destroy loses focus + cursor state,
    // so a test that focuses → types → asserts text races the recreate and
    // the typing lands on a stale editor that immediately unmounts. We use
    // setOptions below to flip read-only on the SAME editor instance.
    //
    // Do include `doc`: the loro-prosemirror plugins close over the LoroDoc
    // passed at editor construction time. If the Resource hydrates a newer doc
    // instance after mount, keeping the editor alive would make remote sync
    // import into one doc while ProseMirror renders another.
    [store, drive, doc, undoSessionGeneration],
  );

  // Tiptap fires `create` from inside a `window.setTimeout(0)` in
  // `Editor.mount()`, i.e. genuinely async and outside React's render/commit
  // cycle. Passing `onCreate` as a `useEditor` option (as before) let it call
  // `setEditorReady` from that timeout even when the render attempt that
  // constructed the editor gets thrown away (e.g. a Suspense retry), landing
  // the update on a fiber that never mounted. Watching it from a `useEffect`
  // instead ties the listener's lifetime to a committed instance of this
  // component, and `editor.isInitialized` covers the case where `create`
  // already fired before this effect ran.
  useEffect(() => {
    if (!editor) return;

    if (editor.isInitialized) {
      setEditorReady(true);

      return;
    }

    const handleCreate = () => setEditorReady(true);
    editor.on('create', handleCreate);

    return () => {
      editor.off('create', handleCreate);
    };
  }, [editor]);

  useFocusedDocItem(editor, editorReady);
  const { contextMenu, closeContextMenu, contextMenuTrigger } =
    useEditorContextMenu(editor);

  useEffect(() => {
    if (editor && editor.isEditable !== canWrite) {
      editor.setOptions(editorAccess(canWrite, id, placeholder));
    }
  }, [editor, canWrite, id, placeholder]);

  // The guard held the empty body back until the right to write was known;
  // a writer still gets it on open, as before.
  useEffect(() => {
    writeRight.set(canWrite);

    if (canWrite && editor && editorReady && initEmptyLoroBody(editor.view))
      save();
  }, [writeRight, canWrite, editor, editorReady, save]);

  useEffect(() => {
    if (!editor || !editorReady) {
      return;
    }

    return registerCollaborativeDocumentEditor(resource.subject, editor);
  }, [editor, editorReady, resource.subject]);

  // Cursor name labels live in the document as real text nodes, so a
  // screen reader (and Playwright's text locator) would read
  // "Ne Dev User w paragraph". Hide the decoration from the a11y tree;
  // the caret itself stays in the DOM for presence tests.
  useEffect(() => {
    if (!editor || !editorReady) {
      return;
    }

    const root = editor.view.dom;

    const hideCursorNames = () => {
      root.querySelectorAll('.ProseMirror-loro-cursor').forEach(el => {
        el.setAttribute('aria-hidden', 'true');
      });
    };

    hideCursorNames();
    const observer = new MutationObserver(hideCursorNames);
    observer.observe(root, { childList: true, subtree: true });

    return () => observer.disconnect();
  }, [editor, editorReady]);

  useEffect(() => {
    if (!agentResource) return;

    const local = ephemeralStore.getLocal();
    ephemeralStore.setLocal({
      anchor: local?.anchor,
      focus: local?.focus,
      user: {
        name: agentResource.props.name ?? 'Untitled Agent',
        color,
      },
    });
  }, [agentResource, ephemeralStore, color]);

  // Sync the comparison (AI-diff) content into the editor. This dispatches a
  // ProseMirror transaction, so it MUST NOT run during render (doing so
  // triggers "Cannot update a component while rendering" — the transaction
  // synchronously notifies BubbleMenu's `useEditorState` subscription while
  // CollaborativeEditor is still rendering — and cascades into editor
  // instability / detached inputs). Run it as a plain effect instead.
  const isComparing = hasAIChanges(resource.subject);

  useEffect(() => {
    if (!editor || !editorReady) return;

    if (isComparing) {
      editor.commands.setComparisonContent(comparisonBaseline ?? '');
    } else {
      editor.commands.setComparisonContent('');
    }
  }, [editor, editorReady, isComparing, comparisonBaseline]);

  return (
    <IsInRTEContex value={true}>
      <TiptapContextProvider editor={editor}>
        <StyledEditorWrapper
          hideEditor={false}
          $embedded={embedded}
          {...contextMenuTrigger}
        >
          {toolbar && canWrite && editorReady && <FormattingToolbar />}
          <DragHandle editor={editor}>
            <FaGripVertical />
          </DragHandle>
          <EditorContent key='rich-editor' editor={editor}>
            <FloatingHint editor={editor}>
              Type &apos;/&apos; for options or &apos;@&apos; for resources
            </FloatingHint>
            <EditorContextMenu
              menu={contextMenu}
              onClose={closeContextMenu}
              resource={resource}
              canWrite={canWrite}
            />
            <EditorEvents onChange={save} />
          </EditorContent>
          {!embedded && (
            <ClickUnderHandler onClick={() => editor?.commands.focus('end')} />
          )}
        </StyledEditorWrapper>
      </TiptapContextProvider>
    </IsInRTEContex>
  );
}

const ClickUnderHandler = styled.div`
  flex: 1;
  width: 100%;
  min-height: 10rem;
`;

export const StyledEditorWrapper = styled(EditorWrapperBase)<{
  $embedded?: boolean;
}>`
  background-color: ${p => (p.$embedded ? 'transparent' : p.theme.colors.bg)};
  box-shadow: none;
  border-radius: ${p => p.theme.radius};
  min-height: ${p => (p.$embedded ? 0 : '10rem')};
  width: 100%;
  flex: 1;
  display: flex;
  flex-direction: column;
  /* Whole editing area reads as a text field on hover. */
  cursor: text;

  & .tiptap {
    width: 100%;
    position: relative;

    /* CSS-only placeholder: shown when the doc is a single empty paragraph.
     * Decoration-free (unlike @tiptap/extension-placeholder) so it never forms
     * a DecorationGroup with the loro cursor plugin → avoids the pm@1.41
     * DecorationGroup.eq crash. */
    &[data-placeholder]:not(.ProseMirror-focused):has(
        > p:first-child:last-child > br.ProseMirror-trailingBreak:only-child
      )::before {
      content: attr(data-placeholder);
      position: absolute;
      top: 0;
      left: 0;
      color: ${p => p.theme.colors.textLight2};
      pointer-events: none;
    }

    /* An assigned item opened from My tasks or a notification. */
    li.doc-task-focused {
      border-radius: ${p => p.theme.radius};
      background-color: ${p => p.theme.colors.bg1};
      outline: 2px solid ${p => p.theme.colors.main};
      outline-offset: 2px;
      transition: background-color 0.3s;
    }

    /* A practice task opens what it is about, so its words are a link. */
    li[data-checked='false']
      p:has([data-testid='doc-task-open'])
      .doc-task-words {
      color: ${p => p.theme.colors.main};
      cursor: pointer;
    }

    ::spelling-error {
      text-decoration: wavy red underline;
    }

    .diff-added {
      background-color: ${p => p.theme.colors.diff.addedBg};
      color: ${p => p.theme.colors.diff.addedFg};
    }

    .diff-removed,
    .diff-removed-node {
      background-color: ${p => p.theme.colors.diff.removedBg};
      color: ${p => p.theme.colors.diff.removedFg};
      text-decoration: line-through;
    }
  }
  .drag-handle {
    align-items: center;
    border-radius: 0.25rem;
    cursor: grab;
    display: flex;
    height: 1.5rem;
    justify-content: center;
    width: 1.5rem;
    color: ${p => p.theme.colors.textLight2};
  }
`;
