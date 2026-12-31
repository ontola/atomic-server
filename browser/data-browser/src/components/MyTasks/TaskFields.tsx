import { useState, type ReactNode } from 'react';
import {
  LuChevronRight,
  LuPencil,
  LuPlus,
  LuUserRoundPlus,
} from 'react-icons/lu';
import { styled } from 'styled-components';
import {
  taskSchema,
  useArray,
  useCanWrite,
  useCurrentAgent,
  useProperty,
  useString,
  useTitle,
  type Resource,
} from '@tomic/react';
import { AtomicLink } from '@tomic/resource-ui/components/AtomicLink';
import AllProps from '@tomic/resource-ui/components/AllProps';
import { AssignMeButton } from '@tomic/resource-ui/components/forms/ValueForm/AssignMeButton';
import { ValueForm } from '@tomic/resource-ui/components/forms/ValueForm/index';
import { SHOWN_ELSEWHERE_PROPS } from '@tomic/resource-ui/helpers/hiddenProperties';
import {
  useParentTask,
  useTaskProgress,
} from '@tomic/resource-ui/hooks/useTaskDone';
import { TaskAssignees } from '@tomic/table-page/TablePage/TaskAssignees';
import { Details } from '@tomic/ui/components/Details';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { Column, Row } from '@tomic/ui/components/Row';
import { useToday } from '@tomic/ui/hooks/useToday';
import { dueDateKey } from '../../helpers/tasks/myTasks';
import { frequencyLabel, historyPeriods } from '../../helpers/tasks/routines';
import { openAssignDialog } from '../Assign/assignDialogState';
import { DueDateChip, shortDueLabel } from '../DueDateChip';
import { MutedRow, Subtasks } from './Subtasks';
import { HistoryRow, RoutineCheckIns } from './RoutineCheckIns';
import { TaskDeadline } from './TaskActions';
import { TaskHistoryButton } from './TaskWork';
import { TaskTimerButton } from './TaskTimerControl';

const props = taskSchema.properties;
const shown = [
  ...SHOWN_ELSEWHERE_PROPS,
  props.body,
  props.assignees,
  props.dueDate,
  props.repeat,
  props.repeatOn,
  props.completedAt,
];

/** Below the title (`TaskTitle`) on a task's own page and in its open row. The
 * table still owns any additional columns, including estimates and custom
 * workflow fields. */
export default function TaskFields({
  resource,
  except = [],
  children,
  partOf,
}: {
  resource: Resource;
  except?: readonly string[];
  children?: ReactNode;
  /** A link to the document or comment this task stands for a part of. */
  partOf?: ReactNode;
}) {
  const [agent] = useCurrentAgent();
  const me = agent?.subject;
  const writable = useCanWrite(resource);
  const canWrite = !!me && writable;
  const [title] = useTitle(resource);
  const [due] = useString(resource, props.dueDate);
  const [legacy] = useString(resource, props.assignee);
  const [body] = useString(resource, props.body);
  const [people] = useArray(resource, props.assignees);
  const assigneesProperty = useProperty(props.assignees);
  const [editingPeople, setEditingPeople] = useState(false);
  const [addingBody, setAddingBody] = useState(false);
  const parent = useParentTask(resource);
  const [parentTitle] = useTitle(parent ?? resource);
  const today = useToday();
  const { state, progress, done, again } = useTaskProgress(resource);
  const repeat = state?.plan?.rule;
  const deadline = progress ? progress.due : dueDateKey(due);
  const history = state ? historyPeriods(state, today, me ?? '', 3) : [];

  return (
    <Fields data-testid='task-details' gap='1.25rem'>
      <Properties>
        {(partOf || parent) && (
          <Line>
            <span>Part of</span>
            {partOf ?? (
              <AtomicLink subject={parent!.subject}>{parentTitle}</AtomicLink>
            )}
          </Line>
        )}
        {(canWrite || deadline) && (
          <Line>
            <span>
              {repeat ? frequencyLabel(repeat, state?.plan?.from) : 'Due date'}
            </span>
            {canWrite ? (
              <TaskDeadline
                resource={resource}
                title={title}
                today={today}
                repeat={repeat}
                due={dueDateKey(due)}
              />
            ) : (
              deadline && <DueDateChip value={deadline} again={again} />
            )}
          </Line>
        )}
        {(canWrite || people.length > 0) && (
          <Line data-editing={editingPeople || undefined}>
            <span>Assignees</span>
            {editingPeople && canWrite ? (
              <ValueForm
                resource={resource}
                propertyURL={props.assignees}
                defaultEditState
                onStateChange={setEditingPeople}
              />
            ) : (
              <Row align='center' wrapItems gap='0.25rem 0.5rem'>
                <TaskAssignees resource={resource} label='Assignees' />
                {canWrite && (
                  <>
                    <AssignMeButton
                      resource={resource}
                      property={assigneesProperty}
                      me={me}
                    />
                    <IconButton
                      title='Assign…'
                      color='textLight'
                      onClick={() => openAssignDialog(resource.subject)}
                    >
                      <LuUserRoundPlus aria-hidden />
                    </IconButton>
                    {people.length > 0 && (
                      <IconButton
                        title='Edit assignees'
                        color='textLight'
                        onClick={() => setEditingPeople(true)}
                      >
                        <LuPencil aria-hidden />
                      </IconButton>
                    )}
                  </>
                )}
              </Row>
            )}
          </Line>
        )}
        {me && (
          <Line>
            <span>Time</span>
            <Row align='center' gap='0.5rem'>
              {!done && (
                <TaskTimerButton
                  showLabel
                  resource={resource}
                  me={me}
                  title={title}
                />
              )}
              <TaskHistoryButton resource={resource} title={title} />
            </Row>
          </Line>
        )}
      </Properties>

      {body || addingBody ? (
        <Column gap='0.5rem'>
          <strong>Description</strong>
          <ValueForm
            resource={resource}
            propertyURL={props.body}
            defaultEditState={addingBody}
            onStateChange={setAddingBody}
          />
        </Column>
      ) : (
        canWrite && (
          <MutedRow
            as='button'
            type='button'
            onClick={() => setAddingBody(true)}
          >
            <LuPlus aria-hidden />
            Add description
          </MutedRow>
        )
      )}

      <Subtasks resource={resource} heading />

      {state && (
        <Column gap='0.4rem'>
          <Row align='center' justify='space-between' wrapItems gap='0.5rem'>
            <strong>History</strong>
            {me && (
              <RoutineCheckIns
                showLabel
                resource={resource}
                today={today}
                me={me}
                title={title}
                canWrite={canWrite}
              />
            )}
          </Row>
          {history.map(period => (
            <HistoryRow key={period.id} period={period} saving={false} />
          ))}
          {!history.length && <small>No check-ins yet</small>}
        </Column>
      )}

      <div>
        <Details
          titleButton={
            <MutedRow as='span'>
              <LuChevronRight aria-hidden />
              Details
            </MutedRow>
          }
          noIndent
          subtle
        >
          {children}
          <AllProps
            resource={resource}
            editable={canWrite}
            columns
            labelByName
            except={[...shown, ...except, ...(legacy ? [] : [props.assignee])]}
          />
        </Details>
      </div>
    </Fields>
  );
}

const Fields = styled(Column)`
  min-width: 0;
  overflow-wrap: anywhere;
  container-type: inline-size;
  small {
    color: ${p => p.theme.colors.textLight};
  }
`;

const Properties = styled.div`
  display: grid;
  gap: 0.25rem;
`;

/* Every value starts at the same place: the buttons lose the room that is
   left of their icon. */
const Line = styled.div`
  display: grid;
  grid-template-columns: minmax(8rem, 22%) minmax(0, 1fr);
  align-items: center;
  gap: 0.5rem;
  min-height: 2rem;
  font-size: 0.925rem;
  & > span:first-child {
    color: ${p => p.theme.colors.textLight};
  }
  &:has(> div:empty) {
    display: none;
  }
  &[data-editing] {
    grid-template-columns: minmax(0, 1fr);
    button {
      white-space: nowrap;
    }
  }
  & > button {
    justify-self: start;
    max-width: 100%;
    white-space: normal;
    font-size: inherit;
    margin-inline-start: -0.4rem;
  }
  /* The label already says it is the due date. */
  ${shortDueLabel}
  [data-date]::after {
    font-size: 0.925rem;
  }
  & > button:not([data-due='overdue'], :hover) {
    color: ${p => p.theme.colors.text};
  }
  & > div > button:first-child {
    margin-inline-start: -0.5rem;
  }
  & > div > button {
    font-size: inherit;
    font-weight: normal;
  }
  [role='group'] {
    font-size: inherit;
    a {
      color: inherit;
    }
  }
  @container (max-width: 19rem) {
    grid-template-columns: minmax(0, 1fr);
  }
`;
