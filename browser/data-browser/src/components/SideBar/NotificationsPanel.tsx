import { styled } from 'styled-components';
import type { useInbox } from '../../hooks/useInbox';
import { NotificationRows } from '../Notifications/NotificationList';
import { NotificationCount } from './AccountMenu';
import { SideBarPanel } from './SideBarPanel';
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
        <Notice role='status'>
          {privateDrive
            ? 'No notifications yet.'
            : 'Notifications need a private drive.'}
        </Notice>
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

const Notice = styled.p`
  margin: 0.25rem 0.5rem;
  color: ${p => p.theme.colors.textLight};
  font-size: 0.875rem;
`;
