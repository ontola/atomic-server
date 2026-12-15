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
import { IssueRow } from '@tomic/table-page/TablePage/Issues/IssueRow';
import { selectStatusModel } from '@tomic/table-page/TablePage/Issues/issueStatus';
import { LoaderBlock } from '@tomic/ui/components/Loader';
import { useMyTasks } from '../../hooks/useMyTasks';
import {
  dueDateKey,
  formatDueDate,
  groupTasks,
  isAssignedTo,
  textSnippet,
  type DueGroup,
} from '../../helpers/tasks/myTasks';
import { setDone } from '../../helpers/tasks/done';
import { driveDisplayName } from '../../helpers/driveDisplayName';
import { entryOfTask } from '../../helpers/tasks/commentTask';
import { useChatLogEntry } from '../../hooks/useChatLog';
import { useOpenComment } from '../../hooks/useOpenComment';
import { useOpenDocItem } from '../../hooks/useOpenDocItem';
import { useDocItem } from '../../hooks/useDocItem';
import { ResourceLinkNavigationContext } from '../ResourceLinkNavigationContext';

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

/**
 * Everything open that is assigned to you, from every drive stored on this
 * device, grouped by due date. Any resource is a task through the shared
 * `task/v1` vocabulary (a table row, a document, a message); the rows are the
 * issue list's. Done is `completed-at`, or a legacy Done status.
 */
export function MyTasksList({ me }: { me: string }): React.JSX.Element {
  const store = useStore();
  const { subjects, loading, scope } = useMyTasks();
  const resources = useResources(subjects);
  const today = new Date();

  const tasks = subjects
    .map(subject => resources.get(subject))
    .filter(
      (r): r is Resource =>
        !!r &&
        !r.error &&
        // Loaded since the query and no longer assigned to me.
        (r.loading || isAssignedTo(r.get(taskSchema.properties.assignees), me)),
    )
    .map(r => ({
      subject: r.subject,
      due: r.get(taskSchema.properties.dueDate),
      status: r.get(taskSchema.properties.status),
      completedAt: r.get(taskSchema.properties.completedAt),
      createdAt: r.get(commits.properties.createdAt) as number | undefined,
    }));
  const groups = groupTasks(tasks, today);

  const toggle = async (subject: string, toClosed: boolean) => {
    try {
      await setDone(store.getResourceLoading(subject), toClosed);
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
      {loading && <Skeleton />}
      {!loading && groups.length === 0 && (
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
  subject,
  onToggleClosed,
}: {
  subject: string;
  onToggleClosed: (subject: string, closed: boolean) => Promise<void>;
}): React.JSX.Element {
  const resource = useResource(subject);
  const canWrite = useCanWrite(resource);
  // Hooks, not `resource.get`: the compiler memoizes plain reads on the
  // Resource object, which stays the same while it loads.
  const [parent] = useString(resource, core.properties.parent);
  const table = useResource(parent ?? unknownSubject);
  const [tableTitle] = useTitle(table);
  // Stamped on every row the drive holds; the parent chain is not loaded.
  const [driveSubject] = useString(resource, DRIVE);
  const drive = useResource(driveSubject ?? unknownSubject);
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
  const where = [
    comment
      ? linkTo && commentedTitle
      : docItem
        ? aboutTitle
        : parent && parent !== driveSubject
          ? tableTitle
          : undefined,
    driveSubject ? driveDisplayName(driveTitle, driveSubject) : undefined,
  ]
    .filter(Boolean)
    .join(' · ');

  const row = (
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
