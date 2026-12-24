import { useMemo } from 'react';
import {
  taskSchema,
  unknownSubject,
  useArray,
  useCanWrite,
  useCurrentAgent,
  useResource,
  useStore,
  useString,
} from '@tomic/react';
import { FaEllipsis, FaUserCheck, FaUserPlus } from 'react-icons/fa6';
import { styled } from 'styled-components';
import { useTaskDone } from '@tomic/resource-ui/hooks/useTaskDone';
import { buildDefaultTrigger } from '@tomic/ui/components/Dropdown/DefaultTrigger';
import { parseEntryId } from '@tomic/resource-ui/helpers/chatLog';
import { includesAgent } from '@tomic/resource-ui/helpers/agentChoices';
import { assignAgent } from '@tomic/resource-ui/components/forms/ValueForm/AssignMeButton';
import { DropdownMenu, type DropdownItem } from '../../components/Dropdown';
import { Checkbox } from '../../components/forms/Checkbox';
import { openAssignDialog } from '../../components/Assign/assignDialogState';
import { assignEntry, setDueDate } from '../../helpers/tasks/commentTask';
import { dueDateKey } from '../../helpers/tasks/myTasks';
import { DueDateChip } from '../../components/DueDateChip';
import { useTaskCompletion } from '../../components/MyTasks/useTaskCompletion';
import { ResourceInline } from '../ResourceInline';

const MoreTrigger = buildDefaultTrigger(<FaEllipsis />, 'More actions');

/**
 * The message's "more" menu: "Assign…" and "Assign to me", the same actions a
 * resource has. `target` is what gets assigned: a comment's entry id (its task
 * resource is made on the first assignment) or an old Message resource.
 * Only someone who may change the message can assign it. `personItems` come
 * after those (report the comment, block its author).
 */
export function CommentTaskMenu({
  target,
  task,
  canAssign,
  personItems,
}: {
  target: string;
  /** The resource holding the assignees, once there is one. */
  task: string | undefined;
  canAssign: boolean;
  personItems: DropdownItem[];
}): React.JSX.Element | null {
  const store = useStore();
  const [agent] = useCurrentAgent();
  const me = agent?.subject;
  const taskResource = useResource(task ?? unknownSubject);
  const [assignees] = useArray(taskResource, taskSchema.properties.assignees);
  const mine = !!me && !!task && includesAgent(assignees, me);

  const assignItems = useMemo((): DropdownItem[] => {
    if (!canAssign) return [];

    const assignMe = async () => {
      if (!me) return;

      try {
        if (parseEntryId(target)) {
          await assignEntry(store, target, me);
        } else {
          await assignAgent(
            await store.getResource(target),
            taskSchema.properties.assignees,
            me,
          );
        }
      } catch (error) {
        store.notifyError(error as Error);
      }
    };

    return [
      {
        id: 'assign',
        label: 'Assign…',
        icon: <FaUserPlus />,
        onClick: () => openAssignDialog(target),
      },
      ...(mine || !me
        ? []
        : [
            {
              id: 'assignMe',
              label: 'Assign to me',
              icon: <FaUserCheck />,
              onClick: () => void assignMe(),
            },
          ]),
    ];
  }, [store, target, me, mine, canAssign]);
  const items = [...assignItems, ...personItems];

  if (items.length === 0) return null;

  return <DropdownMenu items={items} Trigger={MoreTrigger} />;
}

/**
 * Under an assigned message: a done checkbox and who it is assigned to.
 * Nothing while nobody is.
 */
export function CommentTaskLine({
  task,
}: {
  task: string;
}): React.JSX.Element | null {
  const store = useStore();
  const resource = useResource(task);
  const canWrite = useCanWrite(resource);
  const [assignees] = useArray(resource, taskSchema.properties.assignees);
  const [dueValue] = useString(resource, taskSchema.properties.dueDate);
  const due = dueDateKey(dueValue);
  const done = useTaskDone(resource);
  const { toggle, saving, notice } = useTaskCompletion(
    resource,
    done,
    canWrite,
  );

  if (assignees.length === 0) return null;

  const changeDue = async (next: string | undefined) => {
    try {
      await setDueDate(resource, next);
    } catch (error) {
      store.notifyError(error as Error);
    }
  };

  return (
    <TaskLine data-testid='comment-task' data-done={done || undefined}>
      <Checkbox
        checked={done}
        disabled={!canWrite || saving}
        aria-label='Done'
        title={done ? 'Done. Press to reopen.' : 'Mark done'}
        onChange={checked => void toggle(checked)}
      />
      <span>Assigned to</span>
      {assignees.map((assignee, i) => (
        <Assignee key={assignee}>
          <ResourceInline subject={assignee} hideGlyph />
          {i < assignees.length - 1 && ','}
        </Assignee>
      ))}
      <Due>
        {due && <span aria-hidden>·</span>}
        <DueDateChip
          value={due}
          onChange={canWrite ? next => void changeDue(next) : undefined}
          subtleWhenEmpty
        />
      </Due>
      {notice}
    </TaskLine>
  );
}

const TaskLine = styled.div`
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.5ch;
  margin-top: 0.25rem;
  font-size: 0.8rem;
  color: ${p => p.theme.colors.textLight};

  input[type='checkbox']:checked::before {
    background-color: ${p => p.theme.colors.success};
  }

  /* "Add date" only while the message is pointed at or in focus. */
  & [data-empty] {
    opacity: 0;
  }

  [data-entry-key]:hover & [data-empty],
  &:hover [data-empty],
  &:focus-within [data-empty] {
    opacity: 1;
  }
`;

const Assignee = styled.span`
  display: inline-flex;
  align-items: baseline;
  min-width: 0;
`;

/** The due date stays with its separator when the line wraps. */
const Due = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 0.5ch;
`;
