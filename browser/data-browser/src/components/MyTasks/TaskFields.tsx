import { useState, type ReactNode } from 'react';
import { LuListChecks, LuPencil, LuPlus } from 'react-icons/lu';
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
import { TaskCheckbox } from '@tomic/table-page/TablePage/Issues/IssueRow';
import { TaskAssignees } from '@tomic/table-page/TablePage/TaskAssignees';
import { Button } from '@tomic/ui/components/Button';
import { Details } from '@tomic/ui/components/Details';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { Column, Row } from '@tomic/ui/components/Row';
import { useToday } from '@tomic/ui/hooks/useToday';
import { useTaskCompletion } from './useTaskCompletion';
import { dueDateKey } from '../../helpers/tasks/myTasks';
import { frequencyLabel, historyPeriods } from '../../helpers/tasks/routines';
import { paths } from '../../routes/paths';
import { DueDateChip } from '../DueDateChip';
import { Subtasks } from './Subtasks';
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

/** Shared by a task's own page and its open row. The table still owns
 * any additional columns, including estimates and custom workflow fields. */
export default function TaskFields({
  resource,
  except = [],
  children,
  assigneesInComments,
  partOf,
}: {
  resource: Resource;
  except?: readonly string[];
  children?: ReactNode;
  assigneesInComments?: boolean;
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
  const { toggle, saving, notice } = useTaskCompletion(
    resource,
    done,
    canWrite,
  );
  const deadline = progress ? progress.due : dueDateKey(due);
  const history = state ? historyPeriods(state, today, me ?? '', 3) : [];

  return (
    <Fields data-testid='task-details' gap='1.25rem'>
      <Summary data-testid='task-bar' aria-label='Task'>
        <Row align='center' justify='space-between' wrapItems gap='0.5rem'>
          <Row align='center' gap='0.75rem'>
            <TaskCheckbox
              title={title}
              closed={done}
              onChange={toggle}
              readOnly={!canWrite}
            />
            <strong>
              {done ? 'Done' : progress?.skipped ? 'Skipped' : 'Still to do'}
            </strong>
          </Row>
          {me && (
            <Row align='center' gap='0.5rem'>
              <TasksLink clean path={paths.myTasks}>
                <LuListChecks aria-hidden /> My tasks
              </TasksLink>
              {!done && (
                <TaskTimerButton resource={resource} me={me} title={title} />
              )}
              <TaskHistoryButton resource={resource} title={title} />
            </Row>
          )}
        </Row>

        {notice}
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
        {(canWrite || people.length > 0) &&
          (editingPeople || !people.length || !assigneesInComments) && (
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
                <Row align='center' wrapItems gap='0.5rem'>
                  <TaskAssignees resource={resource} label='Assignees' />
                  {canWrite && (
                    <IconButton
                      title='Assignees'
                      color='textLight'
                      onClick={() => setEditingPeople(true)}
                    >
                      {people.length ? (
                        <LuPencil aria-hidden />
                      ) : (
                        <LuPlus aria-hidden />
                      )}
                    </IconButton>
                  )}
                  {canWrite && (
                    <AssignMeButton
                      resource={resource}
                      property={assigneesProperty}
                      me={me}
                    />
                  )}
                </Row>
              )}
            </Line>
          )}
      </Summary>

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
            <HistoryRow key={period.id} period={period} saving={saving} />
          ))}
          {!history.length && <small>No check-ins yet</small>}
        </Column>
      )}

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
          <Row>
            <Button type='button' clean onClick={() => setAddingBody(true)}>
              <LuPlus aria-hidden /> Add description
            </Button>
          </Row>
        )
      )}

      <Details title='Details' noIndent subtle>
        {children}
        <AllProps
          resource={resource}
          editable={canWrite}
          columns
          labelByName
          except={[...shown, ...except, ...(legacy ? [] : [props.assignee])]}
        />
      </Details>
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

const Summary = styled.section`
  display: grid;
  gap: 0.75rem;
  padding: 1rem;
  border: 1px solid ${p => p.theme.colors.bg2};
  border-radius: ${p => p.theme.radius};
  & > :first-child {
    border-bottom: 1px solid ${p => p.theme.colors.bg2};
    padding-bottom: 0.75rem;
  }
`;

const TasksLink = styled(AtomicLink)`
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  font-size: 0.875rem;
`;

const Line = styled.div`
  display: grid;
  grid-template-columns: minmax(7.5rem, 26%) minmax(0, 1fr);
  align-items: center;
  gap: 0.5rem;
  font-size: 0.925rem;
  & > span:first-child {
    color: ${p => p.theme.colors.textLight};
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
  }
  & > button:not([data-due='overdue']) {
    color: ${p => p.theme.colors.main};
    background: ${p => p.theme.colors.mainSelectedBg};
  }
  @container (max-width: 19rem) {
    grid-template-columns: minmax(0, 1fr);
  }
`;
