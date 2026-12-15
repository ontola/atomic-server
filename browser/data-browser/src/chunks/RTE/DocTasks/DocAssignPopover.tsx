import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Editor } from '@tiptap/react';
import {
  core,
  taskSchema,
  unknownSubject,
  useArray,
  useResource,
  useResources,
  useStore,
  useString,
  useTitle,
  type Resource,
} from '@tomic/react';
import { FaUser } from 'react-icons/fa6';
import { styled } from 'styled-components';
import { Button } from '@tomic/ui/components/Button';
import {
  CommandList,
  type CommandListRefType,
} from '@tomic/resource-ui/chunks/RTE/SlashMenu/CommandList';
import { useDriveMembers } from '@tomic/resource-ui/hooks/useAgentOptions';
import { ITEM_TASK_ATTR } from '@tomic/resource-ui/chunks/RTE/assignableTaskItem';
import type { SuggestionItem } from '@tomic/resource-ui/chunks/RTE/types';
import {
  findMentionSubjects,
  rankMentions,
} from '../../../helpers/mentionSearch';
import { parseDueWords } from '../../../helpers/dates/dueWords';
import { dueDateKey } from '../../../helpers/tasks/myTasks';
import { setDueDate } from '../../../helpers/tasks/commentTask';
import { newDocTask, findDocTaskItem } from '../../../helpers/tasks/docTask';
import { DueDateChip } from '../../../components/DueDateChip';

/** A new assignment for the item with `itemId`, or the one of `task`. */
export type DocAssignTarget = { itemId: string } | { task: string };

interface DocAssignPopoverProps {
  editor: Editor;
  target: DocAssignTarget;
  /** The document the item is in. */
  document: string;
  /** The drive whose people are offered first. */
  drive: string;
  onClose: () => void;
}

const noop = () => undefined;

/**
 * The picker of `/assign` (and Cmd/Ctrl+J) in a document, under the item:
 * first who (people first, the same search as `@` in comments), then an
 * optional due date, typed as a word (`tomorrow`, `vrijdag`, `20 dec`) or
 * picked. On an assigned item it changes the person or date, or removes the
 * assignment.
 */
export function DocAssignPopover({
  editor,
  target,
  document: documentSubject,
  drive,
  onClose,
}: DocAssignPopoverProps): React.JSX.Element {
  const store = useStore();
  const existing = 'task' in target ? target.task : undefined;
  const task = useResource(existing ?? unknownSubject);
  const [current] = useArray(task, taskSchema.properties.assignees);
  const [currentDue] = useString(task, taskSchema.properties.dueDate);
  const [picked, setPicked] = useState<string>();
  const assignee = picked ?? current[0];
  const [choosing, setChoosing] = useState(!existing);
  const [words, setWords] = useState('');
  const [pickedDue, setPickedDue] = useState<{ value: string | undefined }>();
  const typedDue = words.trim() ? parseDueWords(words) : undefined;
  const due =
    typedDue ?? (pickedDue ? pickedDue.value : dueDateKey(currentDue));
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const position = useItemPosition(editor, target);
  const dueRef = useRef<HTMLInputElement>(null);
  useTakeFocus(editor, choosing ? undefined : dueRef);

  const close = () => {
    onClose();
    editor.commands.focus();
  };

  // A press outside closes it, like a menu.
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };

    window.document.addEventListener('mousedown', onDown);

    return () => window.document.removeEventListener('mousedown', onDown);
  }, [onClose]);

  const assign = async () => {
    if (!assignee || busy) return;
    setBusy(true);

    try {
      if (existing) {
        await updateTask(task, assignee, current, due, dueDateKey(currentDue));
      } else {
        await assignItem(
          editor,
          store,
          documentSubject,
          (target as { itemId: string }).itemId,
          assignee,
          due,
        );
      }

      close();
    } catch (error) {
      store.notifyError(error as Error);
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!existing || busy) return;
    setBusy(true);

    try {
      const item = findDocTaskItem(editor.state.doc, existing);

      if (item) {
        editor.view.dispatch(
          editor.state.tr.setNodeMarkup(item.pos, undefined, {
            ...item.node.attrs,
            [ITEM_TASK_ATTR]: null,
          }),
        );
      }

      await task.destroy();
      close();
    } catch (error) {
      store.notifyError(error as Error);
      setBusy(false);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  };

  return createPortal(
    <Popover
      ref={ref}
      role='dialog'
      aria-label='Assign'
      data-testid='doc-assign-popover'
      style={position}
      onKeyDown={onKeyDown}
    >
      {choosing ? (
        <PeoplePicker
          editor={editor}
          drive={drive}
          onPick={agent => {
            setPicked(agent);
            setChoosing(false);
          }}
        />
      ) : (
        <Column>
          <Row>
            <FaUser aria-hidden />
            <span>
              Assign to <AgentName subject={assignee} />
            </span>
            <LinkButton type='button' onClick={() => setChoosing(true)}>
              Change
            </LinkButton>
          </Row>
          <Row>
            <DueInput
              ref={dueRef}
              aria-label='Due date'
              data-testid='doc-assign-due'
              placeholder='Due: tomorrow, friday, 20 dec…'
              value={words}
              onChange={e => setWords(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void assign();
                }
              }}
            />
            <DueDateChip
              value={due}
              onChange={value => {
                setWords('');
                setPickedDue({ value });
              }}
            />
          </Row>
          <Row>
            <Button onClick={() => void assign()} disabled={busy || !assignee}>
              {existing ? 'Save' : 'Assign'}
            </Button>
            {existing && (
              <Button subtle onClick={() => void remove()} disabled={busy}>
                Remove assignment
              </Button>
            )}
          </Row>
        </Column>
      )}
    </Popover>,
    window.document.body,
  );
}

/**
 * Saves a new assignment. The item points at the task and the document is
 * saved BEFORE the task: when the server sees the task, the document already
 * says which item it is, so the notification can quote it.
 */
async function assignItem(
  editor: Editor,
  store: ReturnType<typeof useStore>,
  documentSubject: string,
  itemId: string,
  assignee: string,
  due: string | undefined,
) {
  const item = findDocTaskItem(editor.state.doc, itemId, 'itemId');

  if (!item) throw new Error('This item is no longer in the document');

  const task = await newDocTask(store, documentSubject, {
    assignees: [assignee],
    dueDate: due,
    done: !!item.node.attrs.checked,
  });

  const setTask = (value: string | null) => {
    // Found again: the document may have changed meanwhile.
    const current = findDocTaskItem(editor.state.doc, itemId, 'itemId');

    if (!current) return;

    editor.view.dispatch(
      editor.state.tr.setNodeMarkup(current.pos, undefined, {
        ...current.node.attrs,
        [ITEM_TASK_ATTR]: value,
      }),
    );
  };

  setTask(task.subject);

  try {
    await (await store.getResource(documentSubject)).save();
    await task.save();
  } catch (error) {
    setTask(null);
    throw error;
  }
}

async function updateTask(
  task: Resource,
  assignee: string,
  current: string[],
  due: string | undefined,
  currentDue: string | undefined,
) {
  if (current.length !== 1 || current[0] !== assignee) {
    await task.set(taskSchema.properties.assignees, [assignee]);
  }

  if (due !== currentDue) {
    await setDueDate(task, due);
  } else {
    await task.save();
  }
}

/**
 * Focuses `input` when it appears. The command that opened the picker also
 * focuses the editor, a frame later; for a moment, the editor taking focus
 * hands it back.
 */
function useTakeFocus(
  editor: Editor,
  input: React.RefObject<HTMLInputElement | null> | undefined,
) {
  useEffect(() => {
    if (!input) return;

    const take = () => input.current?.focus();
    take();
    const dom = editor.view.dom;
    dom.addEventListener('focus', take);
    const stop = setTimeout(() => dom.removeEventListener('focus', take), 500);

    return () => {
      clearTimeout(stop);
      dom.removeEventListener('focus', take);
    };
  }, [editor, input]);
}

/** Fixed below the item, kept inside the window. */
function useItemPosition(
  editor: Editor,
  target: DocAssignTarget,
): React.CSSProperties {
  // Transparent, not hidden, until placed: a hidden input can not take focus.
  const [style, setStyle] = useState<React.CSSProperties>({ opacity: 0 });
  const selector =
    'task' in target
      ? `li[data-task="${CSS.escape(target.task)}"]`
      : `li[data-item-id="${CSS.escape(target.itemId)}"]`;

  useEffect(() => {
    const place = () => {
      const item = editor.view.dom.querySelector(selector);
      const rect = (item ?? editor.view.dom).getBoundingClientRect();
      const width = Math.min(352, window.innerWidth - 16);
      const left = Math.max(
        8,
        Math.min(rect.left, window.innerWidth - width - 8),
      );
      setStyle({ top: rect.bottom + 4, left, width });
    };

    // After the item is drawn (it may just have become a checklist item).
    const frame = requestAnimationFrame(place);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);

    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [editor, selector]);

  return style;
}

function AgentName({ subject }: { subject: string | undefined }) {
  const [title] = useTitle(useResource(subject ?? unknownSubject));

  return <strong>{subject ? title : '…'}</strong>;
}

/**
 * Who to assign: the drive's people (you first) at once, then people the
 * search finds, as `@` in a comment offers them.
 */
function PeoplePicker({
  editor,
  drive,
  onPick,
}: {
  editor: Editor;
  drive: string;
  onPick: (agent: string) => void;
}): React.JSX.Element {
  const store = useStore();
  const [query, setQuery] = useState('');
  const listRef = useRef<CommandListRefType>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  useTakeFocus(editor, searchRef);
  const memberSubjects = useDriveMembers(drive, core.classes.agent, query);
  const memberResources = useResources(memberSubjects);
  const [found, setFound] = useState<{
    query: string;
    resources: Resource[];
  }>();

  useEffect(() => {
    let cancelled = false;

    // With nothing typed, the drive's people are the list.
    if (!query.trim()) return;

    findMentionSubjects(store, drive, query)
      .then(subjects => Promise.all(subjects.map(s => store.getResource(s))))
      .catch(() => [] as Resource[])
      .then(resources => {
        if (!cancelled) setFound({ query, resources });
      });

    return () => {
      cancelled = true;
    };
  }, [store, drive, query]);

  const loading = !!query.trim() && found?.query !== query;
  const members = memberSubjects
    .map(subject => memberResources.get(subject))
    .filter((r): r is Resource => !!r && !r.loading);
  const items: SuggestionItem[] = rankMentions(
    members,
    loading || !query.trim() ? [] : (found?.resources ?? []),
  )
    .filter(({ isPerson }) => isPerson)
    .map(({ resource }) => ({
      id: resource.subject,
      title: resource.title,
      icon: FaUser,
      command: noop,
    }));

  return (
    <Column>
      <SearchInput
        ref={searchRef}
        aria-label='Search people'
        placeholder='Search people'
        data-testid='doc-assign-search'
        value={query}
        onChange={e => setQuery(e.target.value)}
        onKeyDown={e => {
          if (['ArrowUp', 'ArrowDown', 'Enter'].includes(e.key)) {
            if (items.length === 0) return;
            e.preventDefault();
            listRef.current?.onKeyDown(
              new KeyboardEvent('keydown', { key: e.key }),
            );
          }
        }}
      />
      <CommandList
        ref={listRef}
        items={items}
        loading={loading && items.length === 0}
        command={item => onPick(item.id)}
      />
    </Column>
  );
}

const Popover = styled.div`
  position: fixed;
  z-index: 1000;
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  padding: 0.75rem;
  border: 1px solid ${p => p.theme.colors.bg2};
  border-radius: ${p => p.theme.radius};
  background: ${p => p.theme.colors.bg};
  box-shadow: ${p => p.theme.boxShadowSoft};
  color: ${p => p.theme.colors.text};
  font-size: 0.9rem;

  /* The people list sits inside the popover, not floating on its own. */
  [data-testid='rte-command-list'] {
    box-shadow: none;
    padding: 0;
    background: transparent;
  }
`;

const Column = styled.div`
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
`;

const Row = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
`;

const SearchInput = styled.input`
  font: inherit;
  padding: 0.35rem 0.5rem;
  border: 1px solid ${p => p.theme.colors.bg2};
  border-radius: ${p => p.theme.radius};
  background: ${p => p.theme.colors.bg};
  color: ${p => p.theme.colors.text};

  &:focus-visible {
    outline: none;
    border-color: ${p => p.theme.colors.main};
  }
`;

const DueInput = styled(SearchInput)`
  flex: 1;
  min-width: 10rem;
`;

const LinkButton = styled.button`
  margin-inline-start: auto;
  padding: 0;
  border: none;
  background: none;
  color: ${p => p.theme.colors.main};
  font: inherit;
  cursor: pointer;
`;
