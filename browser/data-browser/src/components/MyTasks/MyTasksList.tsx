import { frequencyLabel } from '../../helpers/tasks/routines';
import { useRef, useState } from 'react';
import { useInView } from 'react-intersection-observer';
import {
  PanelPage,
  PanelLoading,
  PanelList,
  PanelEmpty,
  PanelCreate,
} from '../PanelPage/PanelPage';
import { usePanelSearch, type PanelSearch } from '../PanelPage/usePanelSearch';
import { Panel } from '../SideBar/usePanelList';
import { FaListCheck, FaRegCircle, FaRegCircleCheck } from 'react-icons/fa6';
import { calendarDateToLocalDate } from '@tomic/ui/helpers/dates/calendarDate';
import { LuClock3, LuEllipsisVertical } from 'react-icons/lu';
import { AtomicLink } from '@tomic/resource-ui/components/AtomicLink';
import { styled } from 'styled-components';
import {
  taskSchema,
  unknownSubject,
  useCanWrite,
  useResource,
  useString,
  useTitle,
} from '@tomic/react';
import {
  IssueRow,
  NARROW_TASK_ROW,
  TASK_COMPLETION_MS,
} from '@tomic/table-page/TablePage/Issues/IssueRow';
import { selectStatusModel } from '@tomic/table-page/TablePage/Issues/issueStatus';
import { Button, ButtonClean } from '@tomic/ui/components/Button';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import type { TaskScope } from '../../hooks/useMyTasks';
import { useNewTask } from '../../hooks/useNewTask';
import { useSettings } from '../../helpers/AppSettings';
import {
  dueDateKey,
  groupTasks,
  type DueGroup,
  type TaskLike,
} from '../../helpers/tasks/myTasks';
import { TASK_DRIVE } from '../../helpers/tasks/workflow';
import { useTaskCompletion } from './useTaskCompletion';
import { driveDisplayName } from '../../helpers/driveDisplayName';

import { useAssignedTasks } from './useAssignedTasks';
import { DriveLoadNotice } from '../Drives/DriveLoadNotice';
import { useTaskLink } from './useTaskLink';

import { DueDateChip, shortDueLabel } from '../DueDateChip';
import { TaskAssignees } from '@tomic/table-page/TablePage/TaskAssignees';
import { SubtaskCount } from '@tomic/resource-ui/components/SubtaskCount';
import { Subtasks } from './Subtasks';
import { TaskGroupCreate } from './TaskGroupCreate';
import { QuickTask, type CreateTask, useQuickTaskSchedule } from './QuickTask';
import { TaskDue } from './TaskActions';
import { useTaskMenu } from './TaskMenu';
import { StartOnboardingButton } from '../SideBar/GettingStartedPanel';
import { TimeSpent } from './TimeSpent';
import { WatchOffer } from './WatchOffer';
import { TaskTimerButton, useTaskTimer } from './TaskTimerControl';
import { useToday } from '@tomic/ui/hooks/useToday';
import { useTaskProgress } from '@tomic/resource-ui/hooks/useTaskDone';

function groupTitle(group: DueGroup | 'done' | 'skipped'): string {
  switch (group) {
    case 'skipped':
      return 'Skipped';
    case 'done':
      return 'Completed tasks';
    case 'overdue':
      return 'Overdue';
    case 'today':
      return 'Today';
    case 'thisWeek':
      return 'This week';
    case 'later':
      return 'Later';
    case 'noDate':
      return 'No date';
  }
}

const { Todo, Doing, Blocked, Done } = taskSchema.tags;

/** Open and closed as the shared task vocabulary has them. */
const model = selectStatusModel(taskSchema.properties.status, [
  { subject: Todo, title: 'Todo', closed: false },
  { subject: Doing, title: 'Doing', closed: false },
  { subject: Blocked, title: 'Blocked', closed: false },
  { subject: Done, title: 'Done', closed: true },
]);

export interface TaskFilters {
  scope: TaskScope;
  status?: 'done' | 'all';
  /** Opens with the form for a new task. */
  new?: true;
}

interface MyTasksListProps {
  me: string;
  filters: TaskFilters;
  onChange: (filters: TaskFilters) => void;
}

/** Any resource can be assigned, from a table row to a comment. */
export function MyTasksList({
  me,
  filters,
  onChange,
}: MyTasksListProps): React.JSX.Element {
  const { drive } = useSettings();
  const all = filters.scope === 'all';
  const [timeSpent, setTimeSpent] = useState(false);
  const [creating, setCreating] = useState(!!filters.new);
  const [adding, setAdding] = useState(false);
  const { defaultDue } = useQuickTaskSchedule(me);
  const trigger = useRef<HTMLButtonElement>(null);
  const currentDrive = useResource(drive);
  const [driveTitle] = useTitle(currentDrive);
  const canCreate = useCanWrite(currentDrive);
  const newTask = useNewTask();
  const [searchStatus, setSearchStatus] =
    useState<TaskFilters['status']>('all');
  const search = usePanelSearch(() => setSearchStatus('all'));
  const status = search.term ? searchStatus : filters.status;
  const assigned = useAssignedTasks(me, filters.scope, search.term);

  const changeStatus = (next: TaskFilters['status']) => {
    setTimeSpent(false);
    if (search.term) setSearchStatus(next);
    else onChange({ ...filters, status: next });
  };

  const create: CreateTask | undefined =
    canCreate && drive && newTask
      ? async (name, schedule) => {
          if (!(await newTask(name, schedule))) return false;
          // The user can already be typing the next title while this saves.
          if (search.input.current?.value === search.value) search.change('');
          if (filters.status === 'done')
            onChange({ ...filters, status: undefined });

          return true;
        }
      : undefined;

  const addFromSearch = async () => {
    const title = search.value.trim();

    if (!create || !title || adding) return;

    setAdding(true);

    try {
      await create(title, { due: defaultDue });
    } finally {
      setAdding(false);
    }
  };

  const placeholder = all
    ? `New task in ${driveDisplayName(driveTitle, drive)}`
    : 'New task';

  return (
    <PanelPage
      panel={Panel.Tasks}
      search={timeSpent ? undefined : search}
      onSearchSubmit={create ? addFromSearch : undefined}
      create={
        create && (
          <PanelCreate
            ref={trigger}
            aria-expanded={search.term ? undefined : creating}
            disabled={adding}
            loading={adding ? 'New task' : undefined}
            onClick={search.term ? addFromSearch : () => setCreating(!creating)}
          >
            New task
          </PanelCreate>
        )
      }
      action={
        !timeSpent && (
          <Scope role='group' aria-label='Drives'>
            <ScopeButton
              aria-pressed={!all}
              onClick={() => onChange({ ...filters, scope: 'drive' })}
            >
              This drive
            </ScopeButton>
            <ScopeButton
              aria-pressed={all}
              onClick={() => onChange({ ...filters, scope: 'all' })}
            >
              All drives
            </ScopeButton>
          </Scope>
        )
      }
    >
      {create && creating && (
        <div hidden={timeSpent}>
          <QuickTask
            me={me}
            key={drive}
            placeholder={placeholder}
            onCreate={create}
            onClose={() => {
              setCreating(false);
              trigger.current?.focus();
            }}
          />
        </div>
      )}
      <TaskList
        {...assigned}
        me={me}
        status={status}
        changeStatus={changeStatus}
        timeSpent={timeSpent}
        onShowTimeSpent={() => setTimeSpent(true)}
        onShowAllDrives={
          all ? undefined : () => onChange({ ...filters, scope: 'all' })
        }
        all={all}
        search={search}
        onCreate={create}
        placeholder={placeholder}
        offer={<WatchOffer hidden={timeSpent || !!search.term} />}
      />
    </PanelPage>
  );
}

interface TaskListProps {
  me?: string;
  tasks: TaskLike[];
  pending: boolean;
  loadNotice?: ReturnType<typeof useAssignedTasks>['loadNotice'];
  failed?: boolean;
  status: TaskFilters['status'];
  changeStatus: (status: TaskFilters['status']) => void;
  timeSpent?: boolean;
  onShowTimeSpent?: () => void;
  onShowAllDrives?: () => void;
  all?: boolean;
  search?: Pick<PanelSearch, 'term' | 'clear'>;
  onCreate?: CreateTask;
  placeholder?: string;
  /** Under the filters, above the tasks. */
  offer?: React.ReactNode;
  table?: {
    routinesOnly?: boolean;
    openRow: (subject: string) => void;
    readOnly: boolean;
    createButton?: React.ReactNode;
  };
}

/** Mounting hundreds of rows at once blocks the page for seconds. */
const BATCH = 50;

function MoreRows({ onShow }: { onShow: () => void }) {
  const { ref } = useInView({ onChange: inView => inView && onShow() });

  return <div ref={ref} aria-hidden data-testid='more-tasks' />;
}

/** One checklist for assigned resources and for the rows of a saved table view.
 * The caller owns membership, search, and the destination for new tasks. */
export function TaskList({
  me,
  tasks,
  pending,
  loadNotice,
  failed = !!loadNotice,
  status,
  changeStatus,
  timeSpent,
  onShowTimeSpent,
  onShowAllDrives,
  all = false,
  search,
  onCreate,
  placeholder,
  offer,
  table,
}: TaskListProps) {
  const today = useToday();
  const timer = useTaskTimer();
  const searching = !!search?.term;
  const showDone = status === 'done';
  const showAll = status === 'all';
  // Keep the row in its group while the completion check draws.
  const [completing, setCompleting] = useState(
    () => new Map<string, TaskLike>(),
  );
  const visible =
    !showDone && completing.size
      ? tasks.map(task => completing.get(task.subject) ?? task)
      : tasks;
  const { open, done } = groupTasks(visible, calendarDateToLocalDate(today)!);
  const skipped = visible.filter(task => task.skipped);
  const openCount = tasks.length - done.length - skipped.length;
  const counting = pending && !tasks.length;
  const pinned =
    !table &&
    timer &&
    (!timer.done || completing.has(timer.task)) &&
    (timeSpent || (!searching && !showDone))
      ? timer.task
      : undefined;
  const pinnedTask = tasks.find(task => task.subject === pinned);
  const groups = [
    ...(!showDone ? open : []),
    ...(showAll ? [{ group: 'skipped' as const, tasks: skipped }] : []),
    ...(showDone || showAll ? [{ group: 'done' as const, tasks: done }] : []),
  ]
    .map(group => ({
      ...group,
      tasks: group.tasks.filter(task => task.subject !== pinned),
    }))
    .filter(group => group.tasks.length);
  const empty = !pinned && groups.length === 0;
  const view = `${status} ${search?.term}`;
  const [shown, setShown] = useState({ view, count: BATCH });
  const count = shown.view === view ? shown.count : BATCH;
  const shownGroups: ((typeof groups)[number] & { total: number })[] = [];
  let room = count;

  for (const group of groups) {
    if (room <= 0) break;
    shownGroups.push({
      ...group,
      tasks: group.tasks.slice(0, room),
      total: group.tasks.length,
    });
    room -= group.tasks.length;
  }

  const hasMore = room < 0 || shownGroups.length < groups.length;

  const animate = (subject: string, toClosed: boolean) => {
    const task = toClosed
      ? tasks.find(item => item.subject === subject)
      : completing.get(subject);
    const finish = () =>
      setCompleting(previous => {
        if (!task || previous.get(subject) !== task) return previous;
        const next = new Map(previous);
        next.delete(subject);

        return next;
      });

    if (!toClosed && task) {
      // Reopening from Done can interrupt a check in Open or All.
      finish();
    } else if (
      task &&
      !window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      setCompleting(previous => new Map(previous).set(subject, task));
      window.setTimeout(finish, TASK_COMPLETION_MS);
    }

    return finish;
  };

  return (
    <>
      <Status role='group' aria-label='Task status'>
        <StatusButton
          aria-pressed={!timeSpent && !status}
          onClick={() => changeStatus(undefined)}
        >
          <FaRegCircle aria-hidden /> Open{' '}
          <Badge>{counting ? '…' : openCount}</Badge>
        </StatusButton>
        <StatusButton
          aria-pressed={!timeSpent && showDone}
          onClick={() => changeStatus('done')}
        >
          <FaRegCircleCheck aria-hidden /> Done{' '}
          <Badge>{counting ? '…' : done.length}</Badge>
        </StatusButton>
        <StatusButton
          aria-pressed={!timeSpent && showAll}
          onClick={() => changeStatus('all')}
        >
          <FaListCheck aria-hidden /> All{' '}
          <Badge>{counting ? '…' : tasks.length}</Badge>
        </StatusButton>
        {onShowTimeSpent && (
          <StatusButton aria-pressed={timeSpent} onClick={onShowTimeSpent}>
            <LuClock3 aria-hidden /> Time spent
          </StatusButton>
        )}
        {table?.createButton}
      </Status>
      {offer}
      {pinned && (
        <PanelList
          items={[pinned]}
          data-testid='active-task-timer'
          data-paused={timer?.paused}
          aria-label='Current task'
        >
          {subject => (
            <MyTaskRow
              key={subject}
              me={me}
              subject={subject}
              assignedDrive={pinnedTask?.drive ?? timer?.drive}
              done={false}
              completing={completing.has(pinned)}
              today={today}
              // One that is not in this list is likely in another drive.
              showDrive={all || !pinnedTask}
              onAnimate={animate}
            />
          )}
        </PanelList>
      )}
      {timeSpent && me ? (
        <TimeSpent key={me} me={me} today={today} />
      ) : (
        <>
          {pending && empty && <PanelLoading />}
          {!pending && !failed && empty && (
            <PanelEmpty
              search={search}
              noMatches='No matching tasks'
              title={
                showDone
                  ? 'No completed tasks'
                  : table
                    ? showAll
                      ? 'No tasks'
                      : 'No open tasks'
                    : showAll
                      ? 'No tasks assigned to you'
                      : 'No open tasks assigned to you'
              }
            >
              {table?.routinesOnly && !tasks.length ? (
                <p>
                  {table.readOnly
                    ? 'No repeating tasks in this view.'
                    : 'Add a routine or choose Repeat in a task’s calendar menu.'}
                </p>
              ) : showDone ? (
                <p>Tasks appear here when you mark them done.</p>
              ) : skipped.length && !showDone ? (
                <Button subtle onClick={() => changeStatus('all')}>
                  View skipped tasks
                </Button>
              ) : done.length ? (
                <Button subtle onClick={() => changeStatus('done')}>
                  View completed tasks
                </Button>
              ) : (
                !table && (
                  <p>
                    Tasks assigned to you on documents, messages and table rows
                    appear here.
                  </p>
                )
              )}
              {onShowAllDrives && (
                <Button subtle onClick={onShowAllDrives}>
                  View all drives
                </Button>
              )}
            </PanelEmpty>
          )}
          {!empty &&
            shownGroups.map(({ group, tasks: inGroup, total }) => (
              <section key={group} aria-label={groupTitle(group)}>
                {!showDone && (
                  <GroupHeader>
                    <GroupTitle>
                      {groupTitle(group)} <Badge>{total}</Badge>
                    </GroupTitle>
                    {group !== 'done' && group !== 'skipped' && onCreate && (
                      <TaskGroupCreate
                        group={group}
                        today={today}
                        placeholder={placeholder}
                        onCreate={onCreate}
                      />
                    )}
                  </GroupHeader>
                )}
                <PanelList items={inGroup} data-testid={`my-tasks-${group}`}>
                  {task => (
                    <MyTaskRow
                      key={task.subject}
                      me={me}
                      table={table}
                      subject={task.subject}
                      assignedDrive={task.drive}
                      done={group === 'done'}
                      completing={
                        group !== 'done' && completing.has(task.subject)
                      }
                      today={today}
                      showDrive={all}
                      onAnimate={animate}
                    />
                  )}
                </PanelList>
              </section>
            ))}
          {hasMore && (
            <MoreRows
              // Remounted, it fires again while it is still in view.
              key={count}
              onShow={() => setShown({ view, count: count + BATCH })}
            />
          )}
          {loadNotice && <DriveLoadNotice {...loadNotice} />}
          {failed && table && (
            <Notice role='status'>Couldn’t load some rows.</Notice>
          )}
          {!table && !all && !searching && !showDone && !pending && !failed && (
            <div>
              <StartOnboardingButton />
            </div>
          )}
        </>
      )}
    </>
  );
}

function MyTaskRow({
  me,
  table,
  subject,
  done,
  completing,
  today,
  showDrive,
  onAnimate,
  assignedDrive,
}: {
  me?: string;
  table?: TaskListProps['table'];
  subject: string;
  done: boolean;
  completing: boolean;
  today: string;
  showDrive: boolean;
  onAnimate: (subject: string, closed: boolean) => () => void;
  assignedDrive?: string;
}): React.JSX.Element {
  const resource = useResource(subject);
  const [unfolded, setUnfolded] = useState(false);
  const canWrite = useCanWrite(resource) && !table?.readOnly;
  const {
    title,
    linkTo,
    parent,
    comment,
    docItem,
    standIn,
    path,
    onGuideClick,
  } = useTaskLink(resource);
  // Stamped on every row the drive holds; the parent chain is not loaded.
  const [stamp] = useString(resource, TASK_DRIVE);
  const driveSubject = stamp || assignedDrive;
  const { toggle, notice } = useTaskCompletion(
    resource,
    done,
    canWrite,
    driveSubject,
    value => onAnimate(subject, value),
  );
  const drive = useResource(
    showDrive && driveSubject ? driveSubject : unknownSubject,
    { drive: driveSubject },
  );
  const [driveTitle] = useTitle(drive);
  const [dueValue] = useString(resource, taskSchema.properties.dueDate);
  const { state, progress, again } = useTaskProgress(resource);
  const plan = state?.plan;
  const due = progress ? progress.due : dueDateKey(dueValue);
  // A row straight in the drive names that drive once.
  const source = table
    ? undefined
    : comment || docItem
      ? linkTo
      : parent !== driveSubject
        ? parent
        : undefined;
  const sourceResource = useResource(source ?? unknownSubject, {
    drive: source === parent ? driveSubject : undefined,
  });
  const [sourceTitle] = useTitle(sourceResource);
  const showSource = source && !sourceResource.error;
  const driveName =
    showDrive && driveSubject && !(resource.error && drive.error)
      ? driveDisplayName(drive.error ? undefined : driveTitle, driveSubject)
      : undefined;
  const frequencyText =
    plan && (table || !canWrite) && frequencyLabel(plan.rule, plan.from);
  const hasSource =
    comment || docItem || showSource || driveName || frequencyText;
  const timed = useTaskTimer()?.task === subject;
  const calendar = useRef<HTMLButtonElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const { openMenu, dialog } = useTaskMenu({
    resource,
    me,
    title,
    done,
    canWrite,
    standIn,
    drive: driveSubject,
    onToggleDone: () => void toggle(!done),
    // After the click that closes this menu, or it closes the next one too.
    onSchedule:
      me && canWrite && (!done || plan)
        ? () => requestAnimationFrame(() => calendar.current?.click())
        : undefined,
    button: menuButton,
  });
  const clock = me && !done && (
    <TaskTimerButton resource={resource} me={me} title={title} />
  );

  const row = (
    <IssueRow
      subject={subject}
      model={model}
      numberProp={undefined}
      readOnly={!canWrite}
      onToggleClosed={(_, value) => toggle(value)}
      taskDone={done}
      completing={completing}
      onContextMenu={openMenu}
      title={title}
      linkTo={table ? subject : linkTo}
      linkPath={table ? undefined : path}
      onTitleClickCapture={
        table
          ? event => {
              if (
                event.button !== 0 ||
                event.metaKey ||
                event.ctrlKey ||
                event.shiftKey ||
                event.altKey
              )
                return;
              event.preventDefault();
              event.stopPropagation();
              table.openRow(subject);
            }
          : onGuideClick
      }
      meta={
        <>
          {table && <TaskAssignees resource={resource} label='Assignees' />}
          {hasSource && (
            <Source>
              {driveName && driveSubject && (
                <DriveLink subject={driveSubject} clean>
                  {driveName}
                </DriveLink>
              )}
              {driveName && (comment || docItem || showSource) && (
                <span aria-hidden> · </span>
              )}
              {comment && <Kind>Comment</Kind>}
              {docItem && <Kind>Document</Kind>}
              {(comment || docItem) && showSource && ' '}
              {showSource && (
                <SourceLink subject={source} clean>
                  {sourceTitle}
                </SourceLink>
              )}
              {frequencyText && <span> {frequencyText}</span>}
            </Source>
          )}
          {!canWrite && (!done || again) && due && (
            <DueDateChip value={due} again={again} />
          )}
        </>
      }
      notice={notice}
      details={
        <DueDetails>
          <SubtaskCount
            resource={resource}
            expanded={unfolded}
            onToggle={() => setUnfolded(!unfolded)}
          />
          {me && (
            <TaskDue
              resource={resource}
              me={me}
              title={title}
              today={today}
              done={done}
              canWrite={canWrite}
              due={due}
              repeat={plan?.rule}
              dueRef={calendar}
            />
          )}
        </DueDetails>
      }
      actions={
        <>
          {timed ? clock : <WideOnly>{clock}</WideOnly>}
          <IconButton
            ref={menuButton}
            type='button'
            title='More'
            aria-label={`Open ${title} menu`}
            aria-haspopup='menu'
            color='textLight'
            onClick={openMenu}
          >
            <LuEllipsisVertical aria-hidden />
          </IconButton>
        </>
      }
    />
  );

  return (
    <>
      {row}
      {dialog}
      {unfolded && (
        <Unfolded>
          <Subtasks resource={resource} readOnly={table?.readOnly} />
        </Unfolded>
      )}
    </>
  );
}

/** Under the title of the row it belongs to. */
const Unfolded = styled.li`
  padding-inline: 2.4rem 0.9rem;
`;

/** Everything about where the task lives, cut off as one text when narrow. */
const Source = styled.span`
  display: contents;

  ${NARROW_TASK_ROW} {
    display: block;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
`;

const Kind = styled.span`
  ${NARROW_TASK_ROW} {
    &:not(:last-child)::after {
      content: ' ·';
    }
  }
`;

/** On a phone, check-ins show only as a count. The task's own page has the
 * button, also without a goal to count, and its linked edits. */
const DueDetails = styled.span`
  display: contents;

  ${NARROW_TASK_ROW} {
    ${shortDueLabel}

    /* It has no padding here to make up for. */
    [data-testid='subtask-count'] {
      margin-inline-start: 0;
    }

    [data-check-ins='none'],
    [data-check-ins] svg {
      display: none;
    }

    /* The row's menu opens it. It only shows to the keyboard. */
    && [data-due='none'] {
      position: absolute;
      pointer-events: none;

      &:not(:focus-visible) {
        opacity: 0;
      }
    }
  }
`;

const WideOnly = styled.span`
  display: contents;

  ${NARROW_TASK_ROW} {
    display: none;
  }
`;

const SourceLink = styled(AtomicLink)`
  color: inherit;
  text-decoration: none;
  &:hover,
  &:focus-visible {
    color: ${p => p.theme.colors.main};
    text-decoration: underline;
  }
`;

/** On a phone a long name leaves room for what follows it. */
const DriveLink = styled(SourceLink)`
  ${NARROW_TASK_ROW} {
    &:not(:last-child) {
      display: inline-block;
      max-width: 30cqi;
      overflow: hidden;
      text-overflow: ellipsis;
      vertical-align: bottom;
    }
  }
`;

const Status = styled.div`
  border-bottom: 1px solid ${p => p.theme.colors.bg2};
  display: flex;
  gap: 1rem;
  flex-wrap: wrap;
  @container (max-width: 33rem) {
    width: 100%;
    justify-content: space-between;
    gap: 0.25rem;
    svg {
      display: none;
    }
  }
`;

const Badge = styled.span`
  font-size: 0.8rem;
  font-weight: 500;
  line-height: 1.5;
  text-align: center;
  min-width: 1.5em;
  padding-inline: 0.35em;
  border-radius: 1em;
  background: ${p => p.theme.colors.bg1};
  color: ${p => p.theme.colors.textLight};
`;

const StatusButton = styled(ButtonClean)`
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  padding: 0.625rem 0.1rem;
  border-bottom: 2px solid transparent;
  margin-bottom: -1px;
  font-size: 0.95rem;
  font-weight: 600;
  color: ${p => p.theme.colors.textLight};

  &:hover,
  &[aria-pressed='true'] {
    color: ${p => p.theme.colors.main};
  }
  &[aria-pressed='true'] {
    border-color: currentColor;
  }
  &[aria-pressed='true'] ${Badge} {
    background: ${p => p.theme.colors.mainSelectedBg};
    color: ${p => p.theme.colors.mainSelectedFg};
  }
`;

const Scope = styled.div`
  display: flex;
  gap: 2px;
  padding: 3px;
  border-radius: ${p => p.theme.radius};

  ${NARROW_TASK_ROW} {
    padding: 0;
  }
`;

const ScopeButton = styled(ButtonClean)`
  flex: 1 0 auto;
  padding: 0.35rem 0.75rem;
  font-size: 0.875rem;
  font-weight: 600;
  color: ${p => p.theme.colors.textLight};
  border-radius: calc(${p => p.theme.radius} - 2px);

  ${NARROW_TASK_ROW} {
    position: relative;
    height: 2rem;
    padding: 0 0.5rem;
    font-size: 0.8125rem;

    /* As tall as a finger. */
    &::after {
      content: '';
      position: absolute;
      inset: -0.25rem 0;
    }
  }

  &:hover,
  &[aria-pressed='true'] {
    color: ${p => p.theme.colors.text};
  }
  &[aria-pressed='true'] {
    background: ${p => p.theme.colors.mainSelectedBg};
    color: ${p => p.theme.colors.mainSelectedFg};
  }
`;

const Notice = styled.p`
  margin: 0;
  color: ${p => p.theme.colors.textLight};
`;

const GroupHeader = styled.div`
  display: flex;
  gap: 0.35rem;
  align-items: center;
  margin-bottom: 0.5rem;

  /* Its button is taller than the text. */
  ${NARROW_TASK_ROW} {
    margin-block: -0.5rem;
  }
`;

const GroupTitle = styled.h2`
  display: flex;
  gap: 0.5rem;
  align-items: center;
  font-size: 1rem;
  margin: 0;
`;
