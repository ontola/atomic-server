import { useRef, useState } from 'react';
import { FaGripVertical } from 'react-icons/fa6';
import { LuPlus } from 'react-icons/lu';
import { styled } from 'styled-components';
import {
  dataBrowser,
  taskSchema,
  useCanWrite,
  useStore,
  useString,
  useTitle,
  type Resource,
} from '@tomic/react';
import { AtomicLink } from '@tomic/resource-ui/components/AtomicLink';
import { useResourceContextMenu } from '@tomic/resource-ui/components/ResourceContextMenu/ResourceContextMenuContext';
import {
  computeSortOrder,
  readSortKey,
} from '@tomic/resource-ui/helpers/fractionalSortOrder';
import { useSubtasks } from '@tomic/resource-ui/hooks/useSubtasks';
import { TaskCheckbox } from '@tomic/table-page/TablePage/Issues/IssueRow';
import { TaskAssignees } from '@tomic/table-page/TablePage/TaskAssignees';
import { Row } from '@tomic/ui/components/Row';
import {
  ReorderableList,
  type ItemDragProps,
} from '../../chunks/FormBuilder/ReorderableList';
import { dueDateKey } from '../../helpers/tasks/myTasks';
import { addSubtask } from '../../helpers/tasks/subtasks';
import { Chip, DueDateChip } from '../DueDateChip';
import { useTaskCompletion } from './useTaskCompletion';

/** The subtasks of a task: on its page, and unfolded below its row in a list.
 * Nothing for a task that has none and can't get any. */
export function Subtasks({
  resource,
  readOnly = false,
  heading = false,
}: {
  resource: Resource;
  readOnly?: boolean;
  heading?: boolean;
}): React.JSX.Element | null {
  const store = useStore();
  const { subtasks, done, canHave } = useSubtasks(resource);
  const canWrite = useCanWrite(resource) && !readOnly;
  const input = useRef<HTMLInputElement>(null);
  const [name, setName] = useState('');
  const canAdd = canWrite && canHave;
  const total = subtasks.length;
  const byKey = new Map(subtasks.map(item => [item.resource.subject, item]));

  if (!total && !canAdd) return null;

  const add = async () => {
    const title = name.trim();
    if (!title) return;
    // Clear first: the next one can be typed while this one saves.
    setName('');

    try {
      await addSubtask(store, resource, title);
    } catch (error) {
      setName(current => current || title);
      store.notifyError(error as Error);
    }
  };

  const reorder = async (order: string[], moved: string) => {
    const at = order.indexOf(moved);
    const key = (subject?: string) =>
      readSortKey(subject ? byKey.get(subject)?.resource : undefined);
    const subtask = byKey.get(moved)?.resource;

    try {
      await subtask?.set(
        dataBrowser.properties.sortOrder,
        computeSortOrder(key(order[at - 1]), key(order[at + 1])),
        false,
      );
      await subtask?.save();
    } catch (error) {
      store.notifyError(error as Error);
    }
  };

  return (
    <Section aria-label='Subtasks' data-testid='subtasks' $inset={!heading}>
      {heading && (
        <Row align='baseline' gap='0.5rem'>
          <strong>Subtasks</strong>
          {total > 0 && (
            <Progress aria-label={`${done} of ${total} subtasks done`}>
              {done}/{total}
            </Progress>
          )}
        </Row>
      )}
      <ReorderableList
        subjects={[...byKey.keys()]}
        onReorder={(order, moved) => void reorder(order, moved)}
        disabled={!canWrite}
        handle='custom'
        gap='0'
        renderItem={(subject, _, drag) => {
          const item = byKey.get(subject);

          return (
            item && <SubtaskRow {...item} readOnly={!canWrite} drag={drag} />
          );
        }}
      />
      {canAdd && (
        <MutedRow onClick={() => input.current?.focus()}>
          <LuPlus aria-hidden />
          <input
            ref={input}
            value={name}
            placeholder='Add subtask'
            aria-label='Add subtask'
            enterKeyHint='next'
            onChange={event => setName(event.target.value)}
            onKeyDown={event => {
              // The page's and the dialog's own shortcuts are not for this.
              event.stopPropagation();
              if (event.nativeEvent.isComposing) return;

              if (event.key === 'Enter') {
                event.preventDefault();
                void add();
              } else if (event.key === 'Escape') {
                event.currentTarget.blur();
              }
            }}
          />
        </MutedRow>
      )}
    </Section>
  );
}

function SubtaskRow({
  resource,
  done,
  readOnly,
  drag,
}: {
  resource: Resource;
  done: boolean;
  readOnly: boolean;
  drag: ItemDragProps;
}) {
  const [title] = useTitle(resource);
  const [due] = useString(resource, taskSchema.properties.dueDate);
  const canWrite = useCanWrite(resource) && !readOnly;
  const { toggle, notice } = useTaskCompletion(resource, done, canWrite);
  const { openResourceMenu } = useResourceContextMenu();

  return (
    <Item
      data-testid='subtask'
      data-dragging={drag.isDragging || undefined}
      onContextMenu={event => openResourceMenu(resource.subject, event)}
      {...(readOnly ? {} : drag.itemProps)}
    >
      {!readOnly && (
        <Grip {...drag.handleProps} type='button' title='Move item'>
          <FaGripVertical aria-hidden />
        </Grip>
      )}
      <TaskCheckbox
        title={title}
        closed={done}
        onChange={value => void toggle(value)}
        readOnly={!canWrite}
      />
      <Title subject={resource.subject} draggable={false} $done={done}>
        {title}
      </Title>
      <TaskAssignees resource={resource} label='Assignees' />
      <DueDateChip value={dueDateKey(due)} />
      {notice}
    </Item>
  );
}

const Section = styled.section<{ $inset: boolean }>`
  /* Below a row in a list; on the task itself it lines up with the rest. */
  --task-inset: ${p => (p.$inset ? '0.4rem' : 0)};
  display: flex;
  flex-direction: column;
  min-width: 0;
`;

const Progress = styled.span`
  font-size: 0.875rem;
  font-variant-numeric: tabular-nums;
  color: ${p => p.theme.colors.textLight};
`;

const Item = styled.div`
  position: relative;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.25rem 0.75rem;
  min-height: 2.75rem;
  padding: 0.35rem 0.25rem 0.35rem var(--task-inset);
  border-bottom: 1px solid ${p => p.theme.colors.bg2};

  &[data-dragging] {
    background: ${p => p.theme.colors.bg};
  }

  /* The avatar is enough here. Its link still says who it is. */
  [role='group'] a > span:last-child {
    display: none;
  }

  ${Chip} {
    padding: 0;
    border: 0;
    background: none;
    color: ${p => p.theme.colors.textLight};
  }
`;

const Title = styled(AtomicLink)<{ $done: boolean }>`
  flex: 1 1 8rem;
  min-width: 0;
  overflow-wrap: anywhere;
  color: ${p => (p.$done ? p.theme.colors.textLight : p.theme.colors.text)};
  text-decoration: ${p => (p.$done ? 'line-through' : 'none')};

  &:hover {
    color: ${p => p.theme.colors.main};
  }
`;

/* In the gutter, so it takes no room. A finger drags the row itself. */
const Grip = styled.button`
  position: absolute;
  inset-block: 0;
  right: 100%;
  width: 1rem;
  padding: 0;
  display: grid;
  place-items: center;
  border: none;
  background: none;
  cursor: grab;
  opacity: 0;
  font-size: 0.7rem;
  color: ${p => p.theme.colors.textLight};

  ${Item}:hover &,
  &:focus-visible {
    opacity: 1;
  }
`;

/** A quiet line that adds or opens something, with its icon where a subtask has
 * its circle. */
export const MutedRow = styled.div`
  display: flex;
  align-items: center;
  gap: 0.75rem;
  min-height: 2.75rem;
  padding: 0 0.25rem 0 var(--task-inset, 0);
  border: none;
  background: none;
  font: inherit;
  color: ${p => p.theme.colors.textLight};
  cursor: text;

  &:is(button, span) {
    cursor: pointer;
  }

  > svg {
    flex-shrink: 0;
    /* As wide as a checkbox, so the names line up. */
    margin-inline: 0.18rem;
    font-size: 1.15em;
  }

  [aria-expanded='true'] > & > svg {
    transform: rotate(90deg);
  }

  &:is(button, span):hover {
    color: ${p => p.theme.colors.text};
  }

  > input {
    flex: 1;
    min-width: 0;
    padding: 0.35rem 0;
    border: none;
    outline: none;
    background: none;
    font: inherit;
    color: ${p => p.theme.colors.text};
  }

  > input::placeholder {
    color: ${p => p.theme.colors.textLight};
    opacity: 1;
  }

  &:focus-within > svg {
    color: ${p => p.theme.colors.main};
  }
`;
