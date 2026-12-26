import { useResource } from '@tomic/react';
import type { JSX } from 'react';
import {
  useConversations,
  useConversationsNotice,
} from '../../helpers/conversations/useConversations';
import { ConversationIcon } from '../../views/Conversation/ConversationIcon';
import { ConversationTitle } from '../../views/Conversation/ConversationTitle';
import {
  SideBarMenuItemLink,
  SideBarMenuRow,
  SideBarMenuRowIcon,
  SideBarMenuRowLabel,
} from './SideBarMenuItem';
import { PanelNotice, SideBarPanel } from './SideBarPanel';
import { Panel } from './usePanelList';

interface MessagesPanelProps {
  onItemClick: () => void;
}

/** The signed-in agent's encrypted conversations, from any drive. */
export function MessagesPanel({
  onItemClick,
}: MessagesPanelProps): JSX.Element {
  const conversations = useConversations();
  const notice = useConversationsNotice();

  return (
    <SideBarPanel
      panel={Panel.Messages}
      heightStorageKey='messagesPanelHeight'
      initialHeight={200}
      data-testid='messages-panel'
    >
      {/* The reason, and Retry, are on the Messages page. */}
      {conversations.length === 0 && (
        <PanelNotice>
          {notice ? notice.issues[0].summary : 'No messages yet.'}
        </PanelNotice>
      )}
      {conversations.map(subject => (
        <ConversationLink
          key={subject}
          subject={subject}
          onClick={onItemClick}
        />
      ))}
    </SideBarPanel>
  );
}

/** One conversation as a menu row, titled with who is in it. */
export function ConversationLink({
  subject,
  onClick,
}: {
  subject: string;
  onClick?: () => void;
}): JSX.Element | null {
  const resource = useResource(subject);

  return (
    <SideBarMenuItemLink
      subject={subject}
      clean
      data-testid='conversation-item'
    >
      <SideBarMenuRow onClick={onClick}>
        <SideBarMenuRowIcon>
          <ConversationIcon resource={resource} size='1.4rem' />
        </SideBarMenuRowIcon>
        <SideBarMenuRowLabel>
          <ConversationTitle resource={resource} />
        </SideBarMenuRowLabel>
      </SideBarMenuRow>
    </SideBarMenuItemLink>
  );
}
