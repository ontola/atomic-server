import { useRef, useState } from 'react';
import {
  PanelPage,
  PanelLoading,
  PanelList,
  PanelEmpty,
  PanelCreate,
} from '../PanelPage/PanelPage';
import { usePanelSearch, type PanelSearch } from '../PanelPage/usePanelSearch';
import { Panel } from '../SideBar/usePanelList';
import {
  InputStyled,
  InputWrapper,
} from '@tomic/ui/components/forms/InputStyles';
import {
  FaListCheck,
  FaPlus,
  FaRegCircle,
  FaRegCircleCheck,
} from 'react-icons/fa6';
import { calendarDateToLocalDate } from '@tomic/ui/helpers/dates/calendarDate';
import { LuClock3 } from 'react-icons/lu';
import { AtomicLink } from '@tomic/resource-ui/components/AtomicLink';
import { styled } from 'styled-components';
import {
  taskSchema,
  unknownSubject,
  useCanWrite,
  useResource,
  useStore,
  useString,
  useTitle,
} from '@tomic/react';
import {
  IssueRow,
  TASK_COMPLETION_MS,
} from '@tomic/table-page/TablePage/Issues/IssueRow';
import { selectStatusModel } from '@tomic/table-page/TablePage/Issues/issueStatus';
import { Button, ButtonClean } from '@tomic/ui/components/Button';
import { useNewTask } from '../../hooks/useNewTask';
import { useSettings } from '../../helpers/AppSettings';
import {
  dueDateKey,
  groupTasks,
  isAssignedTo,
  type DueGroup,
  type TaskLike,
} from '../../helpers/tasks/myTasks';
import { setDone } from '../../helpers/tasks/done';
import { driveDisplayName } from '../../helpers/driveDisplayName';

import { useAssignedTasks } from './useAssignedTasks';
import { useTaskLink } from './useTaskLink';

import { DueDateChip } from '../DueDateChip';
import { TaskAssignees } from '@tomic/table-page/TablePage/TaskAssignees';
import { TaskGroupCreate } from './TaskGroupCreate';
import { TaskSchedule } from './TaskSchedule';
import { TaskActions } from './TaskActions';
import { StartOnboardingButton } from '../SideBar/GettingStartedPanel';
import { TaskTimeWeek } from './TaskTimeWeek';
import { useTaskTimer } from './TaskTimerControl';
import { useToday } from '../../hooks/useToday';

function groupTitle(group: DueGroup | 'done'): string {
  switch (group) {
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
/** The drive a stored row belongs to, stamped by the store. */
const DRIVE = 'https://atomicdata.dev/properties/drive';

/** Open and closed as the shared task vocabulary has them. */
const model = selectStatusModel(taskSchema.properties.status, [
  { subject: Todo, title: 'Todo', closed: false },
  { subject: Doing, title: 'Doing', closed: false },
  { subject: Blocked, title: 'Blocked', closed: false },
  { subject: Done, title: 'Done', closed: true },
]);

export interface TaskFilters {
  scope?: 'all';
  status?: 'done' | 'all';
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
  const [week, setWeek] = useState(false);
  const [creating, setCreating] = useState(false);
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
    setWeek(false);
    if (search.term) setSearchStatus(next);
    else onChange({ ...filters, status: next });
  };

  const create =
    canCreate && drive && newTask
      ? async (name: string, due?: string | null) => {
          if (!(await newTask(name, due))) return false;
          search.change('');
          if (filters.status === 'done')
            onChange({ ...filters, status: undefined });

          return true;
        }
      : undefined;
  const placeholder = all
    ? `New task in ${driveDisplayName(driveTitle, drive)}`
    : 'New task';

  return (
    <PanelPage
      panel={Panel.Tasks}
      search={week ? undefined : search}
      create={
        create && (
          <PanelCreate
            ref={trigger}
            aria-expanded={creating}
            onClick={() => setCreating(!creating)}
          >
            New task
          </PanelCreate>
        )
      }
      action={
        !week && (
          <Scope role='group' aria-label='Drives'>
            <ScopeButton
              aria-pressed={!all}
              onClick={() => onChange({ ...filters, scope: undefined })}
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
        <div hidden={week}>
          <QuickTask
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
        week={week}
        onShowWeek={() => setWeek(true)}
        all={all}
        search={search}
        onCreate={create}
        placeholder={placeholder}
      />
    </PanelPage>
  );
}

type CreateTask = (title: string, dueDate?: string | null) => Promise<boolean>;

interface TaskListProps {
  me?: string;
  tasks: TaskLike[];
  pending: boolean;
  failed: boolean;
  status: TaskFilters['status'];
  changeStatus: (status: TaskFilters['status']) => void;
  week?: boolean;
  onShowWeek?: () => void;
  all?: boolean;
  search?: Pick<PanelSearch, 'term' | 'clear'>;
  onCreate?: CreateTask;
  placeholder?: string;
  table?: {
    openRow: (subject: string) => void;
    readOnly: boolean;
    createButton?: React.ReactNode;
  };
}

/** One checklist for assigned resources and for the rows of a saved table view.
 * The caller owns membership, search, and the destination for new tasks. */
export function TaskList({
  me,
  tasks,
  pending,
  failed,
  status,
  changeStatus,
  week,
  onShowWeek,
  all = false,
  search,
  onCreate,
  placeholder,
  table,
}: TaskListProps) {
  const store = useStore();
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
  const openCount = tasks.length - done.length;
  const counting = pending && !tasks.length;
  const pinned =
    !table &&
    timer &&
    (!timer.done || completing.has(timer.task)) &&
    (week || (!searching && !showDone))
      ? timer.task
      : undefined;
  const groups = [
    ...(!showDone ? open : []),
    ...(showDone || showAll ? [{ group: 'done' as const, tasks: done }] : []),
  ]
    .map(group => ({
      ...group,
      tasks: group.tasks.filter(task => task.subject !== pinned),
    }))
    .filter(group => group.tasks.length);
  const empty = !pinned && groups.length === 0;

  const toggle = async (subject: string, toClosed: boolean) => {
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

    try {
      await setDone(store.getResourceLoading(subject), toClosed, store);
    } catch (error) {
      finish();
      store.notifyError(error as Error);
    }
  };

  return (
    <>
      <Status role='group' aria-label='Task status'>
        <StatusButton
          aria-pressed={!week && !status}
          onClick={() => changeStatus(undefined)}
        >
          <FaRegCircle aria-hidden /> Open{' '}
          <Badge>{counting ? '…' : openCount}</Badge>
        </StatusButton>
        <StatusButton
          aria-pressed={!week && showDone}
          onClick={() => changeStatus('done')}
        >
          <FaRegCircleCheck aria-hidden /> Done{' '}
          <Badge>{counting ? '…' : done.length}</Badge>
        </StatusButton>
        <StatusButton
          aria-pressed={!week && showAll}
          onClick={() => changeStatus('all')}
        >
          <FaListCheck aria-hidden /> All{' '}
          <Badge>{counting ? '…' : tasks.length}</Badge>
        </StatusButton>
        {onShowWeek && (
          <StatusButton aria-pressed={week} onClick={onShowWeek}>
            <LuClock3 aria-hidden /> This week
          </StatusButton>
        )}
        {table?.createButton}
      </Status>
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
              done={false}
              completing={completing.has(pinned)}
              today={today}
              showDrive={all}
              onToggleClosed={toggle}
            />
          )}
        </PanelList>
      )}
      {week && me ? (
        <TaskTimeWeek
          key={me}
          me={me}
          today={today}
          latest={timer?.endedAt}
          table={timer?.table}
        />
      ) : (
        <>
          {pending && empty && <PanelLoading />}
          {failed && (
            <Notice role='status'>
              {table
                ? 'Couldn’t load some rows.'
                : all
                  ? 'Some drives couldn’t be loaded.'
                  : 'Couldn’t load tasks for this drive.'}
            </Notice>
          )}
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
              {showDone ? (
                <p>Tasks appear here when you mark them done.</p>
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
            </PanelEmpty>
          )}
          {!empty &&
            groups.map(({ group, tasks: inGroup }) => (
              <section key={group} aria-label={groupTitle(group)}>
                {!showDone && (
                  <GroupHeader>
                    <GroupTitle>
                      {groupTitle(group)} <Badge>{inGroup.length}</Badge>
                    </GroupTitle>
                    {group !== 'done' && onCreate && (
                      <TaskGroupCreate
                        group={group}
                        today={today}
                        placeholder={placeholder}
                        onCreate={(name, due) => onCreate(name, due ?? null)}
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
                      done={group === 'done'}
                      completing={
                        group !== 'done' && completing.has(task.subject)
                      }
                      today={today}
                      showDrive={all}
                      onToggleClosed={toggle}
                    />
                  )}
                </PanelList>
              </section>
            ))}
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

export function QuickTask({
  placeholder,
  onClose,
  onCreate,
}: {
  placeholder: string;
  onClose: () => void;
  onCreate: CreateTask;
}): React.JSX.Element {
  const input = useRef<HTMLInputElement>(null);
  const [title, setTitle] = useState('');
  const today = useToday();
  const [due, setDue] = useState<string | null>();
  const [saving, setSaving] = useState(false);

  return (
    <Entry
      as='form'
      onSubmit={async event => {
        event.preventDefault();
        const name = title.trim();

        if (!name || saving) return;

        input.current?.focus();
        setSaving(true);
        const created = await onCreate(name, due);
        setSaving(false);

        if (created && input.current) {
          setTitle('');
          setDue(undefined);
          // A drive refresh can replace the input while saving the new row.
          // Preserve focus for the next task unless the user moved elsewhere.
          if (document.activeElement === document.body) input.current.focus();
        }
      }}
    >
      <FaPlus aria-hidden />
      <InputStyled
        ref={input}
        autoFocus
        onKeyDown={event => {
          if (
            event.key === 'Escape' &&
            !saving &&
            !event.nativeEvent.isComposing
          ) {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }
        }}
        aria-label='New task'
        placeholder={placeholder}
        autoComplete='off'
        enterKeyHint='done'
        value={title}
        readOnly={saving}
        onChange={event => setTitle(event.target.value)}
      />
      <TaskSchedule
        title='New task'
        today={today}
        value={due ?? undefined}
        onChange={date => {
          setDue(date ?? null);
          input.current?.focus();
        }}
      />
      <Button
        type='submit'
        disabled={!title.trim() || saving}
        loading={saving ? 'Add' : undefined}
      >
        Add
      </Button>
    </Entry>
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
  onToggleClosed,
}: {
  me?: string;
  table?: TaskListProps['table'];
  subject: string;
  done: boolean;
  completing: boolean;
  today: string;
  showDrive: boolean;
  onToggleClosed: (subject: string, closed: boolean) => Promise<void>;
}): React.JSX.Element {
  const resource = useResource(subject);
  const canWrite = useCanWrite(resource) && !table?.readOnly;
  const { title, linkTo, parent, comment, docItem, path, onGuideClick } =
    useTaskLink(resource);
  // Stamped on every row the drive holds; the parent chain is not loaded.
  const [driveSubject] = useString(resource, DRIVE);
  const drive = useResource(
    showDrive && driveSubject ? driveSubject : unknownSubject,
  );
  const [driveTitle] = useTitle(drive);
  const [dueValue] = useString(resource, taskSchema.properties.dueDate);
  const due = dueDateKey(dueValue);
  // A row straight in the drive names that drive once.
  const source = table
    ? undefined
    : comment || docItem
      ? linkTo
      : parent !== driveSubject
        ? parent
        : undefined;
  const [sourceTitle] = useTitle(useResource(source ?? unknownSubject));
  const driveName =
    showDrive && driveSubject
      ? driveDisplayName(driveTitle, driveSubject)
      : undefined;

  return (
    <IssueRow
      subject={subject}
      model={model}
      numberProp={undefined}
      readOnly={!canWrite}
      onToggleClosed={onToggleClosed}
      taskDone={done}
      completing={completing}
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
          {comment && <span>Comment</span>}
          {docItem && <span>Document</span>}

          {source && (
            <SourceLink subject={source} clean>
              {sourceTitle}
            </SourceLink>
          )}
          {source && driveName && <span aria-hidden>·</span>}
          {driveName && driveSubject && (
            <SourceLink subject={driveSubject} clean>
              {driveName}
            </SourceLink>
          )}

          {!canWrite && !done && due && <DueDateChip value={due} />}
        </>
      }
      actions={
        me && (
          <TaskActions
            canReassign={
              !table ||
              isAssignedTo(resource.get(taskSchema.properties.assignees), me)
            }
            resource={resource}
            me={me}
            title={title}
            today={today}
            done={done}
            canWrite={canWrite}
            driveSubject={driveSubject}
            due={due}
          />
        )
      }
    />
  );
}

const SourceLink = styled(AtomicLink)`
  color: inherit;
  text-decoration: none;
  &:hover,
  &:focus-visible {
    color: ${p => p.theme.colors.main};
    text-decoration: underline;
  }
`;

const Entry = styled(InputWrapper)`
  padding: 0.3rem 0.35rem 0.3rem 0.9rem;
  gap: 0.25rem;

  input {
    min-width: 0;
  }
  button:disabled:not([aria-busy]) {
    background: transparent;
    border-color: transparent;
    color: ${p => p.theme.colors.textLight};
    opacity: 1;
    box-shadow: none;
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

  @container (max-width: 22rem) {
    width: 100%;
  }
`;

const ScopeButton = styled(ButtonClean)`
  flex: 1 0 auto;
  padding: 0.35rem 0.75rem;
  font-size: 0.875rem;
  font-weight: 600;
  color: ${p => p.theme.colors.textLight};
  border-radius: calc(${p => p.theme.radius} - 2px);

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
`;

const GroupTitle = styled.h2`
  display: flex;
  gap: 0.5rem;
  align-items: center;
  font-size: 1rem;
  margin: 0;
`;
