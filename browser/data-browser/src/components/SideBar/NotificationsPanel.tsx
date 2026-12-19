import { styled } from 'styled-components';
import type { useInbox } from '../../hooks/useInbox';
import { NotificationRows } from '../Notifications/NotificationList';
import { PanelNotice, SideBarPanel } from './SideBarPanel';
import { Panel } from './usePanelList';

export function NotificationsPanel({
  inbox: { items, loading, unread, privateDrive },
  onItemClick,
}: {
  inbox: ReturnType<typeof useInbox>;
  onItemClick: () => void;
}) {
  return (
    <SideBarPanel
      panel={Panel.Notifications}
      data-testid='notifications-panel'
      pageLabel={unread ? `Notifications, ${unread} unread` : undefined}
      badge={
        unread > 0 && (
          <NotificationCount aria-hidden>
            {unread > 99 ? '99+' : unread}
          </NotificationCount>
        )
      }
      heightStorageKey='notificationsPanelHeight'
      initialHeight={200}
    >
      {!loading && items.length === 0 ? (
        <PanelNotice>
          {privateDrive
            ? 'No notifications yet.'
            : 'Notifications need a personal drive.'}
        </PanelNotice>
      ) : (
        <NotificationRows
          items={items}
          loading={loading}
          onPanelOpen={onItemClick}
        />
      )}
    </SideBarPanel>
  );
}

export const NotificationCount = styled.span`
  flex-shrink: 0;
  min-width: 1.2rem;
  padding: 0 0.35rem;
  border-radius: 999px;
  background: ${p => p.theme.colors.main};
  color: white;
  font-size: 0.7rem;
  font-weight: 600;
  line-height: 1.2rem;
  text-align: center;
`;
