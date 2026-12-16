import { useRef, useState } from 'react';
import {
  InputStyled,
  InputWrapper,
} from '@tomic/ui/components/forms/InputStyles';
import {
  FaListCheck,
  FaPlus,
  FaRegCircle,
  FaRegCircleCheck,
  FaMagnifyingGlass,
} from 'react-icons/fa6';
import { calendarDateToLocalDate } from '@tomic/ui/helpers/dates/calendarDate';
import { LuUserRoundPen } from 'react-icons/lu';
import { AtomicLink } from '@tomic/resource-ui/components/AtomicLink';
import { styled } from 'styled-components';
import {
  commits,
  core,
  dataBrowser,
  taskSchema,
  unknownSubject,
  useArray,
  useCanWrite,
  useResource,
  useResources,
  useStore,
  useString,
  useTitle,
  type Resource,
} from '@tomic/react';
import {
  IssueRow,
  TASK_COMPLETION_MS,
} from '@tomic/table-page/TablePage/Issues/IssueRow';
import { selectStatusModel } from '@tomic/table-page/TablePage/Issues/issueStatus';
import { LoaderBlock } from '@tomic/ui/components/Loader';
import { Button, ButtonClean } from '@tomic/ui/components/Button';
import { useMyTasks } from '../../hooks/useMyTasks';
import { useNewTask } from '../../hooks/useNewTask';
import { useSettings } from '../../helpers/AppSettings';
import {
  dueDateKey,
  groupTasks,
  isAssignedTo,
  textSnippet,
  type DueGroup,
  type TaskLike,
} from '../../helpers/tasks/myTasks';
import { setDone } from '../../helpers/tasks/done';
import { driveDisplayName } from '../../helpers/driveDisplayName';
import { entryOfTask, setDueDate } from '../../helpers/tasks/commentTask';
import { useChatLogEntry } from '../../hooks/useChatLog';
import { useOpenComment } from '../../hooks/useOpenComment';
import { useOpenDocItem } from '../../hooks/useOpenDocItem';
import { useDocItem } from '../../hooks/useDocItem';
import { ResourceLinkNavigationContext } from '../ResourceLinkNavigationContext';
import { DueDateChip } from '../DueDateChip';
import { TaskAction, TaskSchedule } from './TaskSchedule';
import { useToday } from '../../hooks/useToday';
import { useTaskSearch } from './useTaskSearch';
import { openReassignDialog } from '../Assign/assignDialogState';
import { GettingStartedTasks } from '../SideBar/GettingStartedPanel';
import { useOnboardingTasks } from '../SideBar/useGettingStarted';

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

export interface TaskFilters {
  scope?: 'all';
  status?: 'done' | 'all';
  gettingStarted?: true;
}

interface MyTasksListProps {
  me: string;
  filters: TaskFilters;
  onChange: (filters: TaskFilters) => void;
}

/** Any resource can be assigned, from a table row to a comment. */
export function MyTasksList({
  me,
  filters: { gettingStarted, ...filters },
  onChange,
}: MyTasksListProps): React.JSX.Element {
  const store = useStore();
  const { drive } = useSettings();
  const all = filters.scope === 'all';
  const today = useToday();
  const [query, setQuery] = useState('');
  // The sidebar shortcut can target this route while a search is active.
  // Reset just that search, leaving any unsent quick-task draft intact.
  const [wasRevealed, setWasRevealed] = useState(gettingStarted);

  if (wasRevealed !== gettingStarted) {
    setWasRevealed(gettingStarted);
    if (gettingStarted) setQuery('');
  }

  // A search also unfolds the steps it finds, until they are folded again.
  const [revealFound, setRevealFound] = useState(true);
  const [searchStatus, setSearchStatus] =
    useState<TaskFilters['status']>('all');
  const searching = !!query.trim();
  const status = searching ? searchStatus : filters.status;
  const showDone = status === 'done';
  const showAll = status === 'all';
  // Hold only the clicked rows in their original groups while the check draws.
  // Saving starts immediately, even if the user navigates away mid-animation.
  const [completing, setCompleting] = useState(
    () => new Map<string, TaskLike>(),
  );

  const changeStatus = (next: TaskFilters['status']) => {
    if (searching) setSearchStatus(next);
    else onChange({ ...filters, status: next });
  };

  const { subjects, loading, failed } = useMyTasks(filters.scope ?? 'drive');
  const resources = useResources(subjects);
  const pending =
    loading || subjects.some(subject => resources.get(subject)?.loading);

  const assigned = subjects
    .map(subject => resources.get(subject))
    .filter(
      (r): r is Resource =>
        !!r &&
        !r.error &&
        !r.loading &&
        isAssignedTo(r.get(taskSchema.properties.assignees), me),
    );
  const tasks = useTaskSearch(assigned, query).map(r => ({
    subject: r.subject,
    due: r.get(taskSchema.properties.dueDate),
    status: r.get(taskSchema.properties.status),
    completedAt: r.get(taskSchema.properties.completedAt),
    createdAt: r.get(commits.properties.createdAt) as number | undefined,
  }));
  const visible =
    !showDone && completing.size
      ? tasks.map(task => completing.get(task.subject) ?? task)
      : tasks;
  const { open, done } = groupTasks(visible, calendarDateToLocalDate(today)!);
  const groups = [
    ...(!showDone ? open : []),
    ...(showDone || showAll ? [{ group: 'done' as const, tasks: done }] : []),
  ].filter(g => g.tasks.length);
  const { progress, steps } = useOnboardingTasks(!all, query.trim());
  const doneSteps = steps.filter(step => step.done);
  const doneCount = done.length + doneSteps.length;
  const allCount = tasks.length + steps.length;
  const openCount = allCount - doneCount;
  const visibleSteps = showAll
    ? steps
    : showDone
      ? doneSteps
      : steps.filter(step => !step.done);
  const empty = groups.length === 0 && visibleSteps.length === 0;
  const onboarding = visibleSteps.length > 0 && (
    <GettingStartedTasks
      key={`getting-started:${drive}`}
      progress={progress}
      steps={visibleSteps}
      reveal={gettingStarted || (searching && revealFound)}
      onCollapse={() => {
        setRevealFound(false);
        if (gettingStarted) onChange(filters);
      }}
    />
  );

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
      await setDone(store.getResourceLoading(subject), toClosed);
    } catch (error) {
      finish();
      store.notifyError(error as Error);
    }
  };

  return (
    <Column>
      <Header>
        <h1>My tasks</h1>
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
      </Header>
      <QuickTask
        key={drive}
        drive={drive}
        all={all}
        onAdded={() => {
          setQuery('');
          if (filters.status === 'done')
            onChange({ ...filters, status: undefined });
        }}
      />
      <Toolbar>
        <Status role='group' aria-label='Task status'>
          <StatusButton
            aria-pressed={!status}
            onClick={() => changeStatus(undefined)}
          >
            <FaRegCircle aria-hidden /> Open <Badge>{openCount}</Badge>
          </StatusButton>
          <StatusButton
            aria-pressed={showDone}
            onClick={() => changeStatus('done')}
          >
            <FaRegCircleCheck aria-hidden /> Done <Badge>{doneCount}</Badge>
          </StatusButton>
          <StatusButton
            aria-pressed={showAll}
            onClick={() => changeStatus('all')}
          >
            <FaListCheck aria-hidden /> All <Badge>{allCount}</Badge>
          </StatusButton>
        </Status>
        <Search>
          <FaMagnifyingGlass aria-hidden />
          <InputStyled
            type='search'
            aria-label='Search tasks'
            placeholder='Search tasks'
            value={query}
            onChange={event => {
              if (gettingStarted) onChange(filters);
              if (!searching) setSearchStatus('all');
              setRevealFound(true);
              setQuery(event.target.value);
            }}
            onKeyDown={event => {
              if (event.key === 'Escape' && query) {
                event.preventDefault();
                event.stopPropagation();
                setQuery('');
              }
            }}
          />
        </Search>
      </Toolbar>
      {!showDone && onboarding}
      {pending && !groups.length && <Skeleton />}
      {failed && (
        <Notice role='status'>
          {all
            ? 'Some drives couldn’t be loaded.'
            : 'Couldn’t load tasks for this drive.'}
        </Notice>
      )}
      {!pending && !failed && empty && (
        <Empty role='status'>
          <EmptyIcon>
            {showDone || doneCount > 0 ? (
              <FaRegCircleCheck aria-hidden />
            ) : (
              <FaListCheck aria-hidden />
            )}
          </EmptyIcon>
          <h2>
            {searching
              ? 'No matching tasks'
              : showDone
                ? 'No completed tasks'
                : showAll
                  ? 'No tasks assigned to you'
                  : 'No open tasks assigned to you'}
          </h2>
          {searching ? (
            <Button subtle onClick={() => setQuery('')}>
              Clear search
            </Button>
          ) : showDone ? (
            <p>Tasks appear here when you mark them done.</p>
          ) : doneCount ? (
            <Button subtle onClick={() => changeStatus('done')}>
              View completed tasks
            </Button>
          ) : (
            <p>
              Tasks assigned to you on documents, messages and table rows appear
              here.
            </p>
          )}
        </Empty>
      )}
      {!empty &&
        groups.map(({ group, tasks: inGroup }) => (
          <section key={group} aria-label={groupTitle(group)}>
            {!showDone && (
              <GroupTitle>
                {groupTitle(group)} <Badge>{inGroup.length}</Badge>
              </GroupTitle>
            )}
            <List data-testid={`my-tasks-${group}`}>
              {inGroup.map(task => (
                <MyTaskRow
                  key={task.subject}
                  me={me}
                  subject={task.subject}
                  done={group === 'done'}
                  completing={group !== 'done' && completing.has(task.subject)}
                  today={today}
                  showDrive={all}
                  onToggleClosed={toggle}
                />
              ))}
            </List>
          </section>
        ))}
      {/* A finished step has no date, so it goes below the completed tasks. */}
      {showDone && onboarding}
    </Column>
  );
}

function QuickTask({
  drive,
  all,
  onAdded,
}: {
  drive: string;
  all: boolean;
  onAdded: () => void;
}): React.JSX.Element | null {
  const resource = useResource(drive);
  const [driveTitle] = useTitle(resource);
  const canCreate = useCanWrite(resource);
  const newTask = useNewTask();
  const input = useRef<HTMLInputElement>(null);
  const [title, setTitle] = useState('');
  const [saving, setSaving] = useState(false);

  if (!canCreate || !newTask) return null;

  return (
    <Entry
      as='form'
      onSubmit={async event => {
        event.preventDefault();
        const name = title.trim();

        if (!name || saving) return;

        input.current?.focus();
        setSaving(true);
        const created = await newTask(name);
        setSaving(false);

        if (created && input.current) {
          setTitle('');
          onAdded();
        }
      }}
    >
      <FaPlus aria-hidden />
      <InputStyled
        ref={input}
        aria-label='New task'
        placeholder={
          all
            ? `New task in ${driveDisplayName(driveTitle, drive)}`
            : 'New task'
        }
        autoComplete='off'
        enterKeyHint='done'
        value={title}
        readOnly={saving}
        onChange={event => setTitle(event.target.value)}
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
  subject,
  done,
  completing,
  today,
  showDrive,
  onToggleClosed,
}: {
  me: string;
  subject: string;
  done: boolean;
  completing: boolean;
  today: string;
  showDrive: boolean;
  onToggleClosed: (subject: string, closed: boolean) => Promise<void>;
}): React.JSX.Element {
  const store = useStore();
  const resource = useResource(subject);
  const canWrite = useCanWrite(resource);
  // Hooks, not `resource.get`: the compiler memoizes plain reads on the
  // Resource object, which stays the same while it loads.
  const [parent] = useString(resource, core.properties.parent);
  const table = useResource(parent ?? unknownSubject);
  const [tableTitle] = useTitle(table);
  // Stamped on every row the drive holds; the parent chain is not loaded.
  const [driveSubject] = useString(resource, DRIVE);
  const drive = useResource(
    showDrive && driveSubject ? driveSubject : unknownSubject,
  );
  const [driveTitle] = useTitle(drive);
  const [dueValue] = useString(resource, taskSchema.properties.dueDate);
  const due = dueDateKey(dueValue);
  // Anything can be assigned. A message has no name: show its text, and open
  // the chat or the commented resource it belongs to.
  const [isA] = useArray(resource, core.properties.isA);
  const [name] = useString(resource, core.properties.name);
  const [description] = useString(resource, core.properties.description);
  const [about] = useString(resource, dataBrowser.properties.about);
  // A comment's task stands for a chat log entry: its text, opened in the
  // Comments panel on the item it is on.
  const comment = entryOfTask(about);
  const { entry, page: pageSubject } = useChatLogEntry(comment ?? '');
  const commentPage = useResource(pageSubject ?? unknownSubject);
  // Hooks, so the link follows the page as it loads (see above).
  const [commentOn] = useString(commentPage, dataBrowser.properties.about);
  const [commentChat] = useString(commentPage, core.properties.parent);
  const openComment = useOpenComment();
  // A document item's task: the item's text, opened in the document.
  // Classless, like a comment's task (an assigned Message is not an item).
  const aboutResource = useResource(
    !comment && about && isA.length === 0 ? about : unknownSubject,
  );
  const [aboutTitle] = useTitle(aboutResource);
  const docItem = useDocItem(aboutResource, subject);
  const openDocItem = useOpenDocItem();
  const title =
    name !== undefined
      ? undefined
      : comment
        ? (textSnippet(entry?.t) ?? 'Comment')
        : docItem
          ? (textSnippet(docItem.text) ?? 'Checklist item')
          : textSnippet(description);
  const linkTo = comment
    ? (commentOn ?? commentChat)
    : docItem
      ? about
      : isA.includes(dataBrowser.classes.message)
        ? (about ?? parent)
        : undefined;
  const [commentedTitle] = useTitle(useResource(linkTo ?? unknownSubject));
  // A row straight in the drive: the drive names where it is once. A comment
  // names what it is on (its parent is a page of the comment log).
  const source =
    comment || docItem ? linkTo : parent !== driveSubject ? parent : undefined;
  const sourceTitle = comment
    ? commentedTitle
    : docItem
      ? aboutTitle
      : tableTitle;
  const label = title ?? name ?? resource.title;
  const driveName =
    showDrive && driveSubject
      ? driveDisplayName(driveTitle, driveSubject)
      : undefined;

  const row = (
    <IssueRow
      subject={subject}
      model={model}
      numberProp={undefined}
      readOnly={!canWrite}
      onToggleClosed={onToggleClosed}
      taskDone={done}
      completing={completing}
      title={title}
      linkTo={linkTo}
      meta={
        <>
          {comment && <span>Comment</span>}
          {docItem && <span>Document</span>}
          <ResourceLinkNavigationContext value={undefined}>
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
          </ResourceLinkNavigationContext>
          {!canWrite && !done && due && <DueDateChip value={due} />}
        </>
      }
      actions={
        <>
          {!done && canWrite && (
            <TaskSchedule
              today={today}
              title={label}
              value={due}
              onChange={date =>
                void setDueDate(resource, date).catch(error =>
                  store.notifyError(error as Error),
                )
              }
            />
          )}
          {canWrite && (
            <TaskAction
              type='button'
              aria-haspopup='dialog'
              title='Reassign'
              aria-label={`Reassign ${label}`}
              onClick={() => openReassignDialog(subject, me, driveSubject)}
            >
              <LuUserRoundPen aria-hidden />
            </TaskAction>
          )}
        </>
      }
    />
  );

  if (docItem && about) {
    // The title link goes to the document, scrolled to the item.
    return (
      <ResourceLinkNavigationContext
        value={() => void openDocItem(about, subject)}
      >
        {row}
      </ResourceLinkNavigationContext>
    );
  }

  if (!comment) return row;

  // The title link goes to the item; then the panel opens at the comment.
  return (
    <ResourceLinkNavigationContext
      value={() => void openComment(comment, { navigated: true })}
    >
      {row}
    </ResourceLinkNavigationContext>
  );
}

function Skeleton(): React.JSX.Element {
  return (
    <div aria-busy='true' aria-label='Loading tasks'>
      <SkeletonRow />
      <SkeletonRow />
    </div>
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

const Column = styled.div`
  display: flex;
  flex-direction: column;
  gap: 1.25rem;
  padding-top: 0.5rem;

  h1 {
    margin: 0;
  }
`;

const Header = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
`;

const Entry = styled(InputWrapper)`
  padding: 0.3rem 0.35rem 0.3rem 0.9rem;
  gap: 0.25rem;

  input {
    min-width: 0;
  }
  button:disabled:not([aria-busy]) {
    background: ${p => p.theme.colors.bg1};
    border-color: transparent;
    color: ${p => p.theme.colors.textLight};
    opacity: 1;
    box-shadow: none;
  }
`;

const Toolbar = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap-reverse;
  gap: 0.6rem 1rem;
  border-bottom: 1px solid ${p => p.theme.colors.bg2};
`;

const Search = styled(InputWrapper)`
  flex: 1 1 10rem;
  max-width: 14rem;
  padding-inline-start: 0.65rem;
  font-size: 0.9rem;
  margin-bottom: 0.4rem;

  input {
    min-width: 0;
  }
  @container (max-width: 31rem) {
    flex-basis: 100%;
    max-width: none;
    margin-bottom: 0;
  }
`;

const Status = styled.div`
  display: flex;
  gap: 1rem;
  align-self: flex-end;
  @container (max-width: 22rem) {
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
  background: ${p => p.theme.colors.bg1};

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
    background: ${p => p.theme.colors.bg};
    box-shadow: ${p => p.theme.boxShadowSoft};
  }
`;

const Notice = styled.p`
  margin: 0;
  color: ${p => p.theme.colors.textLight};
`;

const Empty = styled.div`
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  padding: clamp(2rem, 10cqw, 4rem) 1rem;
  gap: 0.625rem;

  h2,
  p {
    margin: 0;
  }
  h2 {
    font-size: 1.125rem;
  }
  p {
    max-width: 22rem;
    text-wrap: balance;
    line-height: 1.5;
    color: ${p => p.theme.colors.textLight};
  }
`;

const EmptyIcon = styled.div`
  display: grid;
  place-items: center;
  width: 3.25rem;
  aspect-ratio: 1;
  border-radius: 50%;
  margin-bottom: 0.35rem;
  font-size: 1.5rem;
  color: ${p => p.theme.colors.main};
  background: ${p => p.theme.colors.mainSelectedBg};
`;

const GroupTitle = styled.h2`
  display: flex;
  gap: 0.5rem;
  align-items: center;
  font-size: 1rem;
  margin: 0 0 0.5rem;
`;

const List = styled.ul`
  list-style: none;
  margin: 0;
  padding: 0;
  background: ${p => p.theme.colors.bg};
  border: 1px solid ${p => p.theme.colors.bg2};
  border-radius: ${p => p.theme.radius};
  overflow: hidden;

  & > li {
    margin: 0;
  }

  & > li:first-child {
    border-top: none;
  }
`;

const SkeletonRow = styled(LoaderBlock)`
  height: 3.25rem;
  margin-bottom: 2px;
`;
