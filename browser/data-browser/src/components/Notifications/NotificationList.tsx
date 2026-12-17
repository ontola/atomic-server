import { useEffect } from 'react';
import { FaArrowLeft, FaBell } from 'react-icons/fa6';
import toast from 'react-hot-toast';
import { styled } from 'styled-components';
import {
  core,
  useResource,
  useResourceSnapshot,
  useStore,
  useString,
  useTitle,
} from '@tomic/react';
import { AtomicLink } from '@tomic/resource-ui/components/AtomicLink';
import Markdown from '@tomic/resource-ui/components/datatypes/Markdown';
import { formatTimeAgo } from '@tomic/resource-ui/helpers/formatTimeAgo';
import { Button } from '@tomic/ui/components/Button';
import { Column, Row } from '@tomic/ui/components/Row';
import { LoaderBlock } from '@tomic/ui/components/Loader';
import { useInbox } from '../../hooks/useInbox';
import {
  commentOf,
  documentItemOf,
  groupNotifications,
  isUnread,
  markRead,
  occurredAt,
  opensComments,
  type NotificationGroup,
} from '../../helpers/notifications/inbox';
import { actorName } from '../../helpers/notifications/actorName';
import { paths } from '../../routes/paths';
import type { ResourcePageProps } from '../../views/ResourcePage';
import { ContainerNarrow } from '../Containers';
import { AgentAvatar } from '../Presence/AgentAvatar';
import { useOpenNotification } from './useOpenNotification';
import { focusItem } from '../../helpers/focusedItem';
import { notificationHeadline } from './notificationHeadline';

function reportReadError() {
  toast.error('Could not mark notifications as read.');
}

/** The notifications route and the Inbox resource share this view. */
export function NotificationList(): React.JSX.Element {
  const store = useStore();
  const { items, unread, loading, privateDrive } = useInbox();
  const markAllRead = () =>
    void markRead(
      store,
      items.filter(isUnread).map(n => n.subject),
    ).catch(reportReadError);

  return (
    <ContainerNarrow>
      <Column gap='1.5rem'>
        <Row center justify='space-between' wrapItems>
          <h1>Notifications</h1>
          {unread > 0 && (
            <Button subtle onClick={markAllRead}>
              Mark all as read
            </Button>
          )}
        </Row>
        {items.length === 0 && !loading && (
          <Empty role='status'>
            {privateDrive
              ? 'No notifications yet. Messages, comments, replies and assignments will appear here.'
              : 'Notifications need a private drive.'}
          </Empty>
        )}
        <NotificationRows items={items} loading={loading} />
      </Column>
    </ContainerNarrow>
  );
}

export function NotificationRows({
  items,
  loading,
  onPanelOpen,
}: Pick<ReturnType<typeof useInbox>, 'items' | 'loading'> & {
  onPanelOpen?: () => void;
}) {
  return (
    <List
      aria-label={onPanelOpen ? 'Recent notifications' : 'Notifications'}
      aria-busy={loading}
    >
      {loading &&
        items.length === 0 &&
        [0, 1, 2].map(i => (
          <li key={i}>
            <SkeletonRow />
          </li>
        ))}
      {groupNotifications(items).map(group => (
        <li key={group.key}>
          <Notification group={group} onPanelOpen={onPanelOpen} />
        </li>
      ))}
    </List>
  );
}

export function NotificationPage({
  resource,
}: ResourcePageProps): React.JSX.Element {
  const store = useStore();
  const snapshot = useResourceSnapshot(resource.subject);
  const [group] = groupNotifications([snapshot.resource]);

  useEffect(() => {
    void markRead(store, [resource.subject]).catch(reportReadError);
  }, [store, resource.subject]);

  return (
    <ContainerNarrow>
      <Notification group={group} detail />
    </ContainerNarrow>
  );
}

function Notification({
  group,
  detail,
  onPanelOpen,
}: {
  group: NotificationGroup;
  detail?: boolean;
  onPanelOpen?: () => void;
}) {
  const store = useStore();
  const openTarget = useOpenNotification();
  const latest = group.items[0];
  const [body] = useString(latest, core.properties.description);
  const title = useHeadline(group);
  const timestamp = occurredAt(latest);
  const date = new Date(timestamp);
  const time = timestamp > 0 && Number.isFinite(date.getTime()) && (
    <When dateTime={date.toISOString()} title={date.toLocaleString()}>
      {formatTimeAgo(date)}
    </When>
  );
  const avatarSize = onPanelOpen ? '1.25rem' : '2rem';
  const avatar = group.actors[0] ? (
    <AgentAvatar agentSubject={group.actors[0]} size={avatarSize} />
  ) : (
    <FaBell size={avatarSize} aria-hidden />
  );

  const open = () => {
    onPanelOpen?.();

    if (!detail && group.unread) {
      void markRead(
        store,
        group.items.map(n => n.subject),
      ).catch(reportReadError);
    }

    // An assigned document item: the document, scrolled to the item.
    const docItem = documentItemOf(latest);

    if (docItem) focusItem(docItem);

    void openTarget(
      group.about ?? latest.subject,
      docItem ? false : opensComments(store, group),
      commentOf(latest),
    );
  };

  if (detail) {
    const conversation =
      group.kind === 'chat' ||
      group.kind === 'comment' ||
      group.kind === 'reply' ||
      group.kind === 'mention' ||
      (group.kind === 'assigned' && !!commentOf(latest));

    return (
      <Column gap='1.5rem' align='flex-start'>
        <AtomicLink path={paths.notifications}>
          <FaArrowLeft aria-hidden /> All notifications
        </AtomicLink>
        <Row center>
          {avatar}
          {time}
        </Row>
        <Heading>{title}</Heading>
        {body && <Markdown text={body} />}
        {group.about && (
          <Button onClick={open}>
            {conversation ? 'Open conversation' : 'Open resource'}
          </Button>
        )}
      </Column>
    );
  }

  return (
    <Item
      type='button'
      onClick={open}
      data-panel={onPanelOpen ? '' : undefined}
      title={onPanelOpen ? title : undefined}
      data-unread={group.unread || undefined}
    >
      {avatar}
      <Text>
        <Title>{title}</Title>
        {!onPanelOpen && body && <Body>{body}</Body>}
      </Text>
      {!onPanelOpen && time}
      {group.unread && <Dot role='img' aria-label='Unread' />}
    </Item>
  );
}

function useHeadline(group: NotificationGroup) {
  const [stored] = useString(group.items[0], core.properties.name);
  const [firstTitle] = useTitle(useResource(group.actors[0]));
  const [secondTitle] = useTitle(useResource(group.actors[1]));
  const target = useResource(group.about);
  const [on] = useTitle(target);
  if (!group.actors[0] || !group.about || target.loading || target.error || !on)
    return stored;

  const first = actorName(firstTitle, group.actors[0]) ?? 'Someone';
  const second = actorName(secondTitle, group.actors[1]) ?? 'Someone';
  const others = group.actors.length - 1;
  let who = first;

  if (others === 1) {
    who = `${first} and ${second}`;
  } else if (others > 1) {
    who = `${first} and ${others} others`;
  }

  return (
    notificationHeadline(
      group.kind,
      who,
      on,
      group.items.length,
      !!commentOf(group.items[0]),
      !!documentItemOf(group.items[0]),
    ) ?? stored
  );
}

const Heading = styled.h1`
  overflow-wrap: anywhere;
`;

const Empty = styled.p`
  color: ${p => p.theme.colors.textLight};
`;

const SkeletonRow = styled(LoaderBlock)`
  height: 3.25rem;
`;

const List = styled.ul`
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;

  & > li {
    list-style: none;
    margin: 0;
  }
`;

const Item = styled.button`
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto 0.5rem;
  align-items: center;
  gap: 0.25rem 0.75rem;
  width: 100%;
  padding: 0.6rem 0.75rem;
  border: none;
  border-radius: ${p => p.theme.radius};
  background: transparent;
  color: ${p => p.theme.colors.text};
  text-align: start;
  cursor: pointer;

  @container (max-width: 28rem) {
    grid-template-columns: auto minmax(0, 1fr) 0.5rem;
    align-items: start;
    time {
      grid-column: 2;
      grid-row: 2;
    }
  }

  &[data-unread] {
    background: ${p => p.theme.colors.bg1};
  }

  &[data-panel] {
    grid-template-columns: auto minmax(0, 1fr) 0.5rem;
    align-items: center;
    gap: 0.5rem;
    padding: 0.35rem 0.5rem;
    font-size: 0.875rem;
    background: transparent;

    &:not([data-unread]) {
      color: ${p => p.theme.colors.textLight};
    }

    @media (pointer: coarse) {
      min-height: 2.75rem;
    }
  }

  &:hover,
  &:focus-visible {
    background: ${p => p.theme.colors.bg2};
  }
`;

const Text = styled.span`
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
  min-width: 0;
`;

const Title = styled.span`
  font-weight: 600;
  overflow-wrap: anywhere;
  overflow: hidden;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;

  button[data-panel] & {
    -webkit-line-clamp: 2;
  }

  button:not([data-unread]) & {
    font-weight: 400;
  }
`;

const Body = styled.span`
  color: ${p => p.theme.colors.textLight};
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`;

const When = styled.time`
  font-size: 0.8rem;
  color: ${p => p.theme.colors.textLight};
`;

const Dot = styled.span`
  grid-column: -2;
  grid-row: 1;
  align-self: center;
  width: 0.5rem;
  height: 0.5rem;
  border-radius: 50%;
  background: ${p => p.theme.colors.main};
`;
