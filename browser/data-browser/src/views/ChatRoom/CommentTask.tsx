import { useMemo } from 'react';
import {
  isResourceDone,
  taskSchema,
  unknownSubject,
  useArray,
  useCanWrite,
  useCurrentAgent,
  useResource,
  useStore,
  useNumber,
} from '@tomic/react';
import { FaEllipsis, FaUserCheck, FaUserPlus } from 'react-icons/fa6';
import { styled } from 'styled-components';
import { buildDefaultTrigger } from '@tomic/ui/components/Dropdown/DefaultTrigger';
import { parseEntryId } from '@tomic/resource-ui/helpers/chatLog';
import { includesAgent } from '@tomic/resource-ui/helpers/agentChoices';
import { assignAgent } from '@tomic/resource-ui/components/forms/ValueForm/AssignMeButton';
import { DropdownMenu, type DropdownItem } from '../../components/Dropdown';
import { Checkbox } from '../../components/forms/Checkbox';
import { openAssignDialog } from '../../components/Assign/assignDialogState';
import { assignEntry } from '../../helpers/tasks/commentTask';
import { setDone } from '../../helpers/tasks/done';
import { ResourceInline } from '../ResourceInline';

const MoreTrigger = buildDefaultTrigger(<FaEllipsis />, 'More actions');

/**
 * The message's "more" menu: "Assign…" and "Assign to me", the same actions a
 * resource has. `target` is what gets assigned: a comment's entry id (its task
 * resource is made on the first assignment) or an old Message resource.
 * Only someone who may change the message can assign it.
 */
export function CommentTaskMenu({
  target,
  task,
  canAssign,
}: {
  target: string;
  /** The resource holding the assignees, once there is one. */
  task: string | undefined;
  canAssign: boolean;
}): React.JSX.Element | null {
  const store = useStore();
  const [agent] = useCurrentAgent();
  const me = agent?.subject;
  const taskResource = useResource(task ?? unknownSubject);
  const [assignees] = useArray(taskResource, taskSchema.properties.assignees);
  const mine = !!me && !!task && includesAgent(assignees, me);

  const items = useMemo((): DropdownItem[] => {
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
  }, [store, target, me, mine]);

  if (!canAssign) return null;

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
  const [status] = useArray(resource, taskSchema.properties.status);
  const [completedAt] = useNumber(resource, taskSchema.properties.completedAt);
  const done = isResourceDone(
    completedAt,
    status.length > 0 ? status : undefined,
  );

  if (assignees.length === 0) return null;

  const toggle = async (checked: boolean) => {
    try {
      await setDone(resource, checked);
    } catch (error) {
      store.notifyError(error as Error);
    }
  };

  return (
    <TaskLine data-testid='comment-task' data-done={done || undefined}>
      <Checkbox
        checked={done}
        disabled={!canWrite}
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

  &[data-done] > span:first-of-type {
    text-decoration: line-through;
  }
`;

const Assignee = styled.span`
  display: inline-flex;
  align-items: baseline;
  min-width: 0;
`;
