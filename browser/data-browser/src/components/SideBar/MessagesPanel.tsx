import { useResource } from '@tomic/react';
import type { JSX } from 'react';
import { useConversations } from '../../helpers/conversations/useConversations';
import { ConversationIcon } from '../../views/Conversation/ConversationIcon';
import { ConversationTitle } from '../../views/Conversation/ConversationTitle';
import {
  SideBarMenuItemLink,
  SideBarMenuRow,
  SideBarMenuRowIcon,
  SideBarMenuRowLabel,
} from './SideBarMenuItem';
import { SideBarPanel } from './SideBarPanel';
import { Panel } from './usePanelList';

interface MessagesPanelProps {
  onItemClick: () => void;
}

/** The signed-in agent's encrypted conversations, from any drive. */
export function MessagesPanel({
  onItemClick,
}: MessagesPanelProps): JSX.Element | null {
  const conversations = useConversations();

  // Nothing to show until a conversation exists: one you started, or one
  // someone started with you. Starting one goes through a person (their
  // avatar's Message), so an empty panel would only be noise.
  if (conversations.length === 0) {
    return null;
  }

  return (
    <SideBarPanel
      panel={Panel.Messages}
      heightStorageKey='messagesPanelHeight'
      initialHeight={200}
      data-testid='messages-panel'
    >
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
