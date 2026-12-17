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
import { IssueRow } from '@tomic/table-page/TablePage/Issues/IssueRow';
import { selectStatusModel } from '@tomic/table-page/TablePage/Issues/issueStatus';
import { LoaderBlock } from '@tomic/ui/components/Loader';
import {
  dueDateKey,
  formatDueDate,
  groupTasks,
  type DueGroup,
} from '../../helpers/tasks/myTasks';
import { setDone } from '../../helpers/tasks/done';
import { driveDisplayName } from '../../helpers/driveDisplayName';
import { useAssignedTasks } from './useAssignedTasks';
import {
  ActiveTaskTimer,
  TaskTimerButton,
  useTaskTimer,
} from './TaskTimerControl';
import { useTaskLink } from './useTaskLink';
import { ResourceLinkNavigationContext } from '../ResourceLinkNavigationContext';

function groupTitle(group: DueGroup): string {
  switch (group) {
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

/**
 * Everything open that is assigned to you, from every drive stored on this
 * device, grouped by due date. Any resource is a task through the shared
 * `task/v1` vocabulary (a table row, a document, a message); the rows are the
 * issue list's. Done is `completed-at`, or a legacy Done status.
 */
export function MyTasksList({ me }: { me: string }): React.JSX.Element {
  const store = useStore();
  const { tasks, pending, failed, scope } = useAssignedTasks(me);
  const timer = useTaskTimer(me);
  const groups = groupTasks(
    tasks.filter(task => task.subject !== timer?.task),
    new Date(),
  );

  const toggle = async (subject: string, toClosed: boolean) => {
    try {
      await setDone(store.getResourceLoading(subject), toClosed, store);
    } catch (error) {
      store.notifyError(error as Error);
    }
  };

  return (
    <Column>
      <h1>My tasks</h1>
      <Scope>
        {scope === 'device'
          ? 'Everything assigned to you in the drives stored on this device.'
          : 'Everything assigned to you in this drive.'}
      </Scope>
      <ActiveTaskTimer me={me} />
      {pending && groups.length === 0 && <Skeleton />}
      {failed && <Empty role='status'>Some tasks couldn’t be loaded.</Empty>}
      {!pending && !failed && !timer && groups.length === 0 && (
        <Empty>
          Nothing assigned to you. Assign yourself to a row, a document or a
          message (Assign in its menu), and it shows up here.
        </Empty>
      )}
      {groups.map(({ group, tasks: inGroup }) => (
        <section key={group} aria-label={groupTitle(group)}>
          <GroupTitle>
            {groupTitle(group)} <Count>{inGroup.length}</Count>
          </GroupTitle>
          <List data-testid={`my-tasks-${group}`}>
            {inGroup.map(task => (
              <MyTaskRow
                key={task.subject}
                me={me}
                subject={task.subject}
                onToggleClosed={toggle}
              />
            ))}
          </List>
        </section>
      ))}
    </Column>
  );
}

function MyTaskRow({
  me,
  subject,
  onToggleClosed,
}: {
  me: string;
  subject: string;
  onToggleClosed: (subject: string, closed: boolean) => Promise<void>;
}): React.JSX.Element {
  const resource = useResource(subject);
  const canWrite = useCanWrite(resource);
  const { title, linkTo, parent, comment, docItem, onOpen } =
    useTaskLink(resource);
  // Stamped on every row the drive holds; the parent chain is not loaded.
  const [driveSubject] = useString(resource, DRIVE);
  const drive = useResource(driveSubject ?? unknownSubject);
  const [driveTitle] = useTitle(drive);
  const [dueValue] = useString(resource, taskSchema.properties.dueDate);
  const due = dueDateKey(dueValue);
  // A row straight in the drive names that drive once.
  const source =
    comment || docItem ? linkTo : parent !== driveSubject ? parent : undefined;
  const [sourceTitle] = useTitle(useResource(source ?? unknownSubject));
  const where = [
    source && sourceTitle,
    driveSubject ? driveDisplayName(driveTitle, driveSubject) : undefined,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <ResourceLinkNavigationContext value={onOpen}>
      <IssueRow
        subject={subject}
        model={model}
        numberProp={undefined}
        readOnly={!canWrite}
        onToggleClosed={onToggleClosed}
        closeLabel='Done'
        title={title}
        linkTo={linkTo}
        meta={
          <>
            {comment && <span>Comment</span>}
            {docItem && <span>Document</span>}
            {due && <span>Due {formatDueDate(due)}</span>}
            {where && <span>{where}</span>}
            <TaskTimerButton me={me} resource={resource} title={title} />
          </>
        }
      />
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

const Column = styled.div`
  display: flex;
  flex-direction: column;
  gap: ${p => p.theme.size(3)};

  h1 {
    margin-bottom: 0;
  }
`;

const Scope = styled.p`
  margin: 0;
  color: ${p => p.theme.colors.textLight};
`;

const Empty = styled.p`
  color: ${p => p.theme.colors.textLight};
`;

const GroupTitle = styled.h2`
  font-size: 1rem;
  margin: 0 0 0.25rem;
`;

const Count = styled.span`
  color: ${p => p.theme.colors.textLight};
  font-weight: normal;
`;

const List = styled.ul`
  list-style: none;
  margin: 0;
  padding: 0;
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
