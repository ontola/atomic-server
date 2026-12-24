import { useEffect, useEffectEvent, useRef } from 'react';
import { LuChevronRight, LuListChecks, LuX } from 'react-icons/lu';
import { styled } from 'styled-components';
import { canonicalizeScheme, frequency } from '@tomic/lib';
import {
  taskSchema,
  useArray,
  useCanWrite,
  useCurrentAgent,
  useResource,
  useString,
  useValue,
} from '@tomic/react';
import { TaskCheckbox } from '@tomic/table-page/TablePage/Issues/IssueRow';
import {
  useTaskDone,
  useIsTaskRow,
} from '@tomic/resource-ui/hooks/useTaskDone';
import { AtomicLink } from '@tomic/resource-ui/components/AtomicLink';
import { Button } from '@tomic/ui/components/Button';
import { DESKTOP_DOWNLOAD_URL } from '../Logo';
import { openExternal } from '../../helpers/openExternal';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { focusItem } from '../../helpers/focusedItem';
import { useTaskCompletion } from './useTaskCompletion';
import { dueDateKey, isAssignedTo } from '../../helpers/tasks/myTasks';
import { useOpenComment } from '../../hooks/useOpenComment';
import { useToday } from '@tomic/ui/hooks/useToday';
import { paths } from '../../routes/paths';
import { TaskActions, TaskDue } from './TaskActions';
import { TaskHistoryButton } from './TaskWork';
import { useTaskLink } from './useTaskLink';

interface Props {
  subject: string;
  target: string;
  onClose: () => void;
}

/** All actions operate on the assignment. The resource below can be a
 * different object, for example a document containing an assigned comment. */
export function TaskBar({ subject, target, onClose }: Props) {
  const [agent] = useCurrentAgent();
  const task = useResource(subject);
  const { title, comment, docItem, linkTo, practice, desktopInstall } =
    useTaskLink(task);
  const canWrite = useCanWrite(task);
  const [assignees] = useArray(task, taskSchema.properties.assignees);
  const [due] = useString(task, taskSchema.properties.dueDate);
  const [body] = useString(task, taskSchema.properties.body);
  const [drive] = useString(task, 'https://atomicdata.dev/properties/drive');
  const today = useToday();
  const [repeat] = useValue(task, taskSchema.properties.repeat);
  const done = useTaskDone(task);
  const { toggle, notice } = useTaskCompletion(task, done, canWrite);
  const taskRow = useIsTaskRow(task);
  const openComment = useOpenComment();
  const page = canonicalizeScheme(target);
  const show =
    agent?.subject &&
    !task.loading &&
    !task.error &&
    assignees.length > 0 &&
    (canonicalizeScheme(linkTo ?? subject) === page ||
      // A lesson about the drive itself ("Name your drive") is done on its page.
      (!!practice && !!drive && canonicalizeScheme(drive) === page));
  const item = docItem ? subject : undefined;
  const bar = useRef<HTMLElement>(null);
  const focus = useEffectEvent(() => {
    if (comment) void openComment(comment, { navigated: true });
    // What to do is in this bar, also when the item was pressed further down.
    else if (practice) bar.current?.scrollIntoView({ block: 'nearest' });
    else if (item) focusItem(item);
  });

  useEffect(() => {
    if (show) focus();
  }, [show, comment, item]);

  if (!show) return null;

  const onTaskPage = canonicalizeScheme(subject) === page;
  // A task row already has these controls on its page. Assignments on a
  // different resource (including comments) still need their own bar.
  if (onTaskPage && taskRow) return null;

  return (
    <Bar
      ref={bar}
      role='region'
      aria-label='Task'
      data-testid='task-bar'
      $compact={onTaskPage}
    >
      <MainRow>
        <Summary>
          <TaskCheckbox
            title={title}
            closed={done}
            onChange={toggle}
            readOnly={!canWrite}
          />
          <Details>
            <Breadcrumb>
              <AtomicLink clean path={paths.myTasks}>
                <LuListChecks aria-hidden /> My tasks
              </AtomicLink>
              <LuChevronRight aria-hidden />
              {done
                ? 'Done'
                : comment
                  ? 'Comment'
                  : docItem
                    ? 'Checklist item'
                    : 'Open'}
            </Breadcrumb>
            {!onTaskPage && (
              <Title title={title} $done={done}>
                {title}
              </Title>
            )}
          </Details>
        </Summary>
        <Controls>
          <TaskDue
            resource={task}
            me={agent.subject}
            title={title}
            today={today}
            done={done}
            canWrite={canWrite}
            due={dueDateKey(due)}
            repeat={frequency(repeat)}
          />
          <TaskActions
            resource={task}
            me={agent.subject}
            title={title}
            done={done}
            canWrite={canWrite}
            canReassign={isAssignedTo(assignees, agent.subject)}
            driveSubject={drive}
          />
          <TaskHistoryButton title={title} resource={task} />
        </Controls>
        <Close
          title='Close task bar'
          aria-label='Close task bar'
          onClick={onClose}
          color='textLight'
        >
          <LuX />
        </Close>
      </MainRow>
      {notice}
      {!onTaskPage && practice && body && !done && (
        <Instructions>
          {body}
          {desktopInstall && (
            <Button
              ghost
              onClick={() => void openExternal(DESKTOP_DOWNLOAD_URL)}
            >
              Get the desktop app
            </Button>
          )}
        </Instructions>
      )}
    </Bar>
  );
}

const Bar = styled.section<{ $compact: boolean }>`
  background: ${p => p.theme.colors.bg};
  padding-block: ${p => (p.$compact ? '0.375rem' : '0.875rem')};
  padding-inline: clamp(1rem, 3cqw, 2rem);
  container-type: inline-size;
  box-shadow: ${p => p.theme.boxShadowSoft};
`;

const MainRow = styled.div`
  display: grid;
  align-items: center;
  grid-template-columns: minmax(0, 1fr) auto auto;
  gap: 0.5rem;
  @container (max-width: 34rem) {
    grid-template-columns: minmax(0, 1fr) auto;
  }
`;

const Summary = styled.div`
  display: flex;
  align-items: center;
  gap: 0.875rem;
  min-width: 0;
`;

const Details = styled.div`
  min-width: 0;
`;

const Breadcrumb = styled.div`
  display: flex;
  align-items: center;
  gap: 0.3rem;
  color: ${p => p.theme.colors.textLight};
  font-size: 0.8125rem;
  &:not(:last-child) {
    margin-bottom: 0.15rem;
  }
  a {
    display: inline-flex;
    gap: 0.3rem;
    align-items: center;
  }
`;

const Title = styled.strong<{ $done: boolean }>`
  display: -webkit-box;
  overflow: hidden;
  overflow-wrap: anywhere;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  text-decoration: ${p => (p.$done ? 'line-through' : 'none')};
`;

const Controls = styled.div`
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.25rem;
  @container (max-width: 34rem) {
    grid-row: 2;
    grid-column: 1 / -1;
    margin-inline-start: 1.75rem;
  }
`;

const Close = styled(IconButton)`
  grid-row: 1;
  grid-column: -2 / -1;
`;

const Instructions = styled.p`
  color: ${p => p.theme.colors.textLight};
  margin: 0.5rem 0 0 2.375rem;
  font-size: 0.9375rem;
  line-height: 1.5;
  max-width: 75ch;
`;
