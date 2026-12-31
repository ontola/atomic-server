import {
  ai,
  commits,
  core,
  dataBrowser,
  useAllMembers,
  useCollection,
  useResource,
  useTitle,
} from '@tomic/react';
import type { JSX } from 'react';
import { LuMessageCircle } from 'react-icons/lu';
import { useSettings } from '@helpers/AppSettings';
import { useAISidebar } from '@components/AI/AISidebarContext';
import { usePrivateDrive } from '@hooks/usePrivateDrive';
import {
  SideBarMenuRow,
  SideBarMenuRowLabel,
  SideBarMenuRowIcon,
  SideBarMenuItemLink,
} from './SideBarMenuItem';
import { PanelNotice, SideBarPanel } from './SideBarPanel';
import { Panel } from './usePanelList';

/** Discover chats throughout the private drive, including legacy duplicate folders. */
export function AIChatsPanel(): JSX.Element | null {
  const { agent } = useSettings();
  const { privateDrive, loading } = usePrivateDrive();
  const chats = useDriveChats(privateDrive);

  if (!agent) return null;

  return (
    <SideBarPanel
      panel={Panel.AIChats}
      heightStorageKey='aiChatsPanelHeight'
      data-testid='ai-chats-panel'
    >
      {!loading && chats.length === 0 && (
        <PanelNotice>No AI chats yet.</PanelNotice>
      )}
      {chats.map(subject => (
        <ChatLink key={subject} subject={subject} />
      ))}
    </SideBarPanel>
  );
}

/** Live class query, independent of the drive's storage-folder pointer. */
export function useDriveChats(drive: string | undefined): string[] {
  const { collection, ready } = useCollection(
    {
      property: core.properties.isA,
      value: drive ? ai.classes.aiChat : undefined,
      filters: drive
        ? [
            {
              property: 'https://atomicdata.dev/properties/drive',
              value: drive,
            },
          ]
        : undefined,
      drive,
      sort_by: commits.properties.createdAt,
      sort_desc: true,
    },
    { pageSize: 100 },
  );

  return useAllMembers(ready && drive ? collection : undefined);
}

function ChatLink({ subject }: { subject: string }) {
  const resource = useResource(subject);
  const [title] = useTitle(resource);
  const emoji = resource.get(dataBrowser.properties.emoji) as
    | string
    | undefined;
  const { openChat } = useAISidebar();

  // The full page says that it could not be loaded, and offers to retry.
  if (resource.error) return null;

  return (
    <SideBarMenuItemLink
      subject={subject}
      clean
      onClick={event => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
          return;
        event.preventDefault();
        openChat(subject);
      }}
    >
      <SideBarMenuRow>
        <SideBarMenuRowIcon>
          {emoji ? <span aria-hidden>{emoji}</span> : <LuMessageCircle />}
        </SideBarMenuRowIcon>
        <SideBarMenuRowLabel>{title || 'Untitled Chat'}</SideBarMenuRowLabel>
      </SideBarMenuRow>
    </SideBarMenuItemLink>
  );
}
