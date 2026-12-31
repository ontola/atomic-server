import { useEffect } from 'react';
import { useLocation } from '@tanstack/react-router';
import { useInView } from 'react-intersection-observer';
import { FaUserPlus } from 'react-icons/fa6';
import {
  dataBrowser,
  taskSchema,
  useArray,
  useCurrentAgent,
  useProperty,
  useResource,
  useStore,
  useTitle,
} from '@tomic/react';
import { TaskAssignees } from '@tomic/table-page/TablePage/TaskAssignees';
import { AssignMeButton } from '@tomic/resource-ui/components/forms/ValueForm/AssignMeButton';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { styled } from 'styled-components';
import { canAssign } from '../../actions/resourceActions';
import { useActionContext } from '../../actions/useActionContext';
import { openAssignDialog } from '../Assign/assignDialogState';
import { RightPanel } from '../RightPanel/RightPanel';
import { useRightPanel } from '../RightPanel/RightPanelContext';
import { useContextualPanel } from '../RightPanel/useContextualPanel';
import { useCurrentSubject } from '../../helpers/useCurrentSubject';
import { useIsTaskRow } from '@tomic/resource-ui/hooks/useTaskDone';
import { useLastSeenComments } from '@tomic/resource-ui/hooks/useLastSeenComments';
import { getResourcesDrive } from '../../helpers/getResourcesDrive';
import { getOrCreateCommentsFolder } from '../../helpers/standardLocations';
import { ChatView, useChatMessages } from '../../views/ChatRoom/ChatRoomView';
import { CommentsAboutContext } from '../../views/ChatRoom/commentPeople';
import { refreshBlockedPeople } from '../../embed/hostPeople';
import type { EntryAssignment } from '../../helpers/tasks/commentTask';
import { Column, Row } from '@tomic/ui/components/Row';

/**
 * Right-side panel showing the comments on the current resource. Comments are
 * entries in ChatLog pages whose `about` points at the resource (older ones are
 * Message resources) — there is no chatroom container, so the thread needs no
 * setup step and the first comment is just a regular client-signed commit.
 */
export const CommentsPanelContainer: React.FC = () => {
  const [pageSubject] = useCurrentSubject();
  const pathname = useLocation({ select: location => location.pathname });
  const { commentSubject, clearCommentTarget } = useRightPanel();
  // The panel's scope outlives a navigation (it is keyed by agent + drive), so
  // a thread opened for something on *this* page — a table row — must not
  // follow the user to the next one.
  useEffect(() => {
    clearCommentTarget();
  }, [pageSubject, pathname, clearCommentTarget]);
  const subject = commentSubject ?? pageSubject;
  const isOpen = useContextualPanel('comments', subject);

  return (
    <RightPanel isOpen={isOpen} testId='comments-panel'>
      {isOpen && subject && (
        <CommentsPanel subject={subject} isRowThread={!!commentSubject} />
      )}
      {isOpen && !subject && (
        <EmptyState>Open a resource to see its comments.</EmptyState>
      )}
    </RightPanel>
  );
};

function CommentsPanel({
  subject,
  isRowThread,
}: {
  subject: string;
  isRowThread: boolean;
}) {
  return (
    <PanelWrapper>
      <PanelTitle>Comments</PanelTitle>
      {/* Which row you are commenting on isn't visible from the panel
       * otherwise — the page behind it still shows the whole table. */}
      {isRowThread && <ThreadSubtitle subject={subject} />}
      <Comments key={subject} subject={subject} />
    </PanelWrapper>
  );
}

function ThreadSubtitle({ subject }: { subject: string }) {
  const resource = useResource(subject);
  const [title] = useTitle(resource);

  return <Subtitle data-testid='comments-panel-subtitle'>{title}</Subtitle>;
}

export function RowComments({ subject }: { subject: string }) {
  // The thread can sit below a long list of fields. Merely opening a row
  // shouldn't clear its unread marker.
  const { ref, inView } = useInView({ threshold: 0.4 });

  return (
    <Discussion ref={ref} data-testid='row-comments'>
      <h2>Comments</h2>
      <Comments subject={subject} inline visible={inView} />
    </Discussion>
  );
}

/** Per agent: someone who signs in next must not see this draft. */
export const commentDraftKey = (agent: string | undefined, subject: string) =>
  `${agent} ${subject}`;

function Comments({
  subject,
  inline = false,
  visible = true,
}: {
  subject: string;
  inline?: boolean;
  visible?: boolean;
}) {
  const store = useStore();
  const [agent] = useCurrentAgent();
  const resource = useResource(subject);
  const [assignees] = useArray(resource, taskSchema.properties.assignees);
  // An open task has them among its fields, above the comments.
  const isTask = useIsTaskRow(resource);
  const { messages, loading, olderCount, loadOlder, send } = useChatMessages(
    subject,
    dataBrowser.properties.about,
  );
  const [, markSeen] = useLastSeenComments(subject);

  // The app's own screens can have changed the block list meanwhile.
  useEffect(() => {
    void refreshBlockedPeople();
  }, [subject]);

  const draftKey = commentDraftKey(agent?.subject, subject);

  const seenCount = messages.length + olderCount;
  useEffect(() => {
    if (visible && seenCount > 0) {
      markSeen(seenCount);
    }
  }, [visible, seenCount, markSeen]);

  const handleSend = async (
    text: string,
    replyTo?: string,
    assign?: EntryAssignment,
  ) => {
    // Comments live in the drive's Comments folder (a standard location) so
    // their read rights can differ from the commented resource itself.
    const drive = await getResourcesDrive(resource, store);
    const commentsFolder = await getOrCreateCommentsFolder(store, drive);
    await send(text, { parent: commentsFolder, replyTo, assign });
  };

  return (
    <>
      {assignees.length > 0 && !(inline && isTask) && (
        <CommentAssignees subject={subject} />
      )}
      <CommentsAboutContext value={subject}>
        <ChatView
          key={draftKey}
          draftKey={draftKey}
          assignable
          inlineComments={inline}
          messages={messages}
          loading={loading}
          olderCount={olderCount}
          onLoadOlder={loadOlder}
          onSend={handleSend}
          noContainerPadding
          threadSubject={subject}
        />
      </CommentsAboutContext>
    </>
  );
}

function CommentAssignees({ subject }: { subject: string }) {
  const ctx = useActionContext(subject);
  const [agent] = useCurrentAgent();
  const property = useProperty(taskSchema.properties.assignees);

  return (
    <AssignmentStrip data-testid='comment-assignees'>
      <span>Assignees</span>
      <Row align='center' wrapItems gap='0.25rem'>
        <TaskAssignees resource={ctx.resource} label='Assignees' />
        {canAssign(ctx) && (
          <AssignMeButton
            resource={ctx.resource}
            property={property}
            me={agent?.subject}
          />
        )}
      </Row>
      {canAssign(ctx) && (
        <IconButton
          type='button'
          title='Assign…'
          aria-label='Assign…'
          onClick={() => openAssignDialog(subject)}
        >
          <FaUserPlus aria-hidden />
        </IconButton>
      )}
    </AssignmentStrip>
  );
}

const AssignmentStrip = styled.div`
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: 0.5rem;
  flex-shrink: 0;
  max-height: 5rem;
  overflow: auto;
  margin-bottom: ${p => p.theme.size(1)};
  color: ${p => p.theme.colors.textLight};
  font-size: 0.85rem;
`;

const Discussion = styled.section`
  margin-block-start: ${p => p.theme.size(3)};
  textarea {
    scroll-margin-block-end: 0.25rem;
  }
  border-top: 1px solid ${p => p.theme.colors.bg2};
  /* Like the headings of a task's other parts. */
  h2 {
    margin: 0;
    padding-block: ${p => p.theme.size(3)} 0.5rem;
    font: inherit;
    font-weight: bold;
  }
`;

const PanelWrapper = styled(Column)`
  height: 100%;
`;

const PanelTitle = styled.h2`
  font-size: 1rem;
  margin: 0;
  padding-block: ${p => p.theme.size(2)};
`;

const Subtitle = styled.p`
  margin: 0;
  padding-bottom: ${p => p.theme.size(2)};
  color: ${p => p.theme.colors.textLight};
  font-size: 0.85rem;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`;

const EmptyState = styled.div`
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 0.4rem;
  height: 100%;
  color: ${p => p.theme.colors.textLight};
`;
