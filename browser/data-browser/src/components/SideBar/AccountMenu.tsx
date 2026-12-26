import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type JSX,
  type RefObject,
} from 'react';
import { styled } from 'styled-components';
import { SideBarButton } from './SideBarItem';
import { SideBarMenuRowIcon, SideBarMenuRowLabel } from './SideBarMenuItem';
import { SideBarIconButton } from './SideBarPanel';
import {
  LuDownload,
  LuEllipsis,
  LuInfo,
  LuMessageSquare,
  LuSettings,
  LuTrash2,
  LuUser,
  LuUsers,
} from 'react-icons/lu';
import {
  core,
  dataBrowser,
  unknownSubject,
  useCanWrite,
  useCurrentAgent,
  useResource,
  useResourceSnapshot,
  useStore,
  useString,
} from '@tomic/react';
import { toast } from 'react-hot-toast';
import { useSettings } from '../../helpers/AppSettings';
import { constructOpenURL } from '../../helpers/navigation';
import { getOrCreateTrashFolder } from '../../helpers/standardLocations';
import {
  getOrCreateContactsTable,
  moveLooseContacts,
} from '../../helpers/contactsTable';
import { paths } from '../../routes/paths';
import { Panel, panelTitle } from './usePanelList';
import { panelIcons } from './panelIcons';
import { NotificationCount } from './NotificationsPanel';
import { useNavigateWithTransition } from '../../hooks/useNavigateWithTransition';
import { usePrivateDrive } from '../../hooks/usePrivateDrive';
import { useHasManagedAccount } from '../../hooks/useHasManagedAccount';
import { useIsLinkedToAccount } from '../../hooks/useIsLinkedToAccount';
import { useKeptAccounts } from '../../hooks/useKeptAccounts';
import {
  KeptAccountAvatar,
  keptAccountDetail,
  keptAccountName,
} from '../KeptAccounts';
import { fallbackAccountName } from './accountRowName';
import { useAccountAddress } from './useAccountAddress';
import {
  DIVIDER,
  DropdownMenu,
  type DropdownItem,
} from '@tomic/resource-ui/components/Dropdown/index';
import type { DropdownTriggerProps } from '@tomic/ui/components/Dropdown/DropdownTrigger';
import { Row } from '@tomic/ui/components/Row';
import { layerClosed } from '@tomic/resource-ui/hooks/useBackToClose';
import { ResourceGlyph } from '../ResourceGlyph';
import { useCombineRefs } from '@tomic/ui/hooks/useCombineRefs';
import { useFeedbackDialog } from './FeedbackButton';
import { isErrorReportingEnabled } from '../../helpers/sentry';
import { OPEN_FEEDBACK_EVENT } from '../../actions/appMenuItems';
import {
  getSyncIcon,
  getSyncLabel,
  hasSyncWarning,
  useSyncActivity,
} from './syncStatus';

// Non standard event type so we have to type it ourselfs for now.
type BeforeInstallPromptEvent = {
  preventDefault: () => void;
  prompt: () => Promise<{ outcome: 'accepted' | 'dismissed' }>;
};

export interface AccountMenuProps {
  hiddenPanels: { panel: Panel; url: string }[];
  unread: number;
  /** Called after an item navigates somewhere. Used for closing the sidebar. */
  onItemClick: () => void;
}

/** Return focus to More after closing Feedback. */
const MoreContext = createContext<{
  triggerRef: RefObject<HTMLButtonElement | null>;
  unread: number;
}>({ triggerRef: { current: null }, unread: 0 });

export function AccountMenu({
  onItemClick,
  hiddenPanels,
  unread,
}: AccountMenuProps): JSX.Element {
  const [agent] = useCurrentAgent();
  const navigate = useNavigateWithTransition();
  const syncActivity = useSyncActivity();
  const syncLabel = getSyncLabel(syncActivity);
  const syncTitle =
    syncActivity.state === 'busy' ? syncLabel : `Sync: ${syncLabel}`;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const feedback = useFeedbackDialog({ triggerRef });
  const [install, showInstallButton] = useInstallPrompt();
  const store = useStore();
  const { drive } = useSettings();
  const driveResource = useResource(drive);
  const [trashFolder] = useString(
    driveResource,
    dataBrowser.properties.trashFolder,
  );
  const agentCanWrite = useCanWrite(driveResource);
  const { privateDrive } = usePrivateDrive();
  const { accounts, busy, switchTo } = useKeptAccounts();

  // "Give feedback" in the More menu opens this menu's feedback dialog.
  // Error pages and dialogs have their own FeedbackButton and don't listen.
  const openFeedback = feedback.open;
  useEffect(() => {
    window.addEventListener(OPEN_FEEDBACK_EVENT, openFeedback);

    return () => window.removeEventListener(OPEN_FEEDBACK_EVENT, openFeedback);
  }, [openFeedback]);

  const goTo = (path: string) => () => {
    navigate(path);
    onItemClick();
  };

  // The Trash folder is created on first use. Until then the item is offered
  // to agents that can write the drive, and opening it creates the folder.
  // Read-only agents only see it once a Trash folder exists.
  const showTrash = !!trashFolder || agentCanWrite;

  const goToTrash = async () => {
    try {
      const trash = trashFolder ?? (await getOrCreateTrashFolder(store, drive));

      navigate(constructOpenURL(trash));
      onItemClick();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not open Trash');
    }
  };

  // Your own contacts, so in your private drive, whichever drive is open.
  const goToContacts = async (home: string) => {
    try {
      const [table] = await Promise.all([
        getOrCreateContactsTable(store, home),
        layerClosed(),
      ]);

      // Just made, but not by the person: don't ask them to name it.
      store.consumeRecentlyCreated(table);
      navigate(constructOpenURL(table));
      onItemClick();
      // Not waited for: rows appear in the open table as they move.
      await moveLooseContacts(store, home, table);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not open Contacts');
    }
  };

  // A warning icon leads to the banner that explains it.
  const goToSync = () => {
    if (hasSyncWarning(syncActivity)) {
      void navigate({ to: `${paths.sync}#sync-problem` });
      onItemClick();
    } else {
      goTo(paths.sync)();
    }
  };

  const items: DropdownItem[] = [
    ...hiddenPanels.map(({ panel, url }) => {
      const Icon = panelIcons[panel];

      return {
        id: panel,
        label: panelTitle(panel),
        icon: <Icon aria-hidden />,
        onClick: goTo(url),
        suffix: panel === Panel.Notifications && unread > 0 && (
          <NotificationCount aria-label={`Notifications, ${unread} unread`}>
            {unread > 99 ? '99+' : unread}
          </NotificationCount>
        ),
      };
    }),
    ...(hiddenPanels.length ? [DIVIDER] : []),
    ...(privateDrive
      ? [
          {
            id: 'contacts',
            label: 'Contacts',
            icon: <LuUsers />,
            helper: 'People you invited by email',
            onClick: () => goToContacts(privateDrive),
          },
        ]
      : []),
    ...(showTrash
      ? [
          {
            id: 'trash',
            label: 'Trash',
            icon: <LuTrash2 />,
            helper: 'Items you deleted from this drive',
            onClick: goToTrash,
          },
        ]
      : []),
    ...(isErrorReportingEnabled()
      ? [
          {
            id: 'feedback',
            label: 'Feedback',
            icon: <LuMessageSquare />,
            helper: 'Report a bug or suggest an improvement',
            onClick: feedback.open,
          },
        ]
      : []),
    {
      id: 'about',
      label: 'About',
      icon: <LuInfo />,
      helper: 'Welcome page, tells about this app',
      onClick: goTo(paths.about),
    },
    ...(showInstallButton
      ? [
          {
            id: 'install-app',
            label: 'Install App',
            icon: <LuDownload />,
            helper: 'Install app to desktop',
            onClick: install,
          },
        ]
      : []),
    ...(accounts.length ? [DIVIDER] : []),
    ...accounts.map(account => ({
      id: `account-${account.subject}`,
      label: `Switch to ${keptAccountName(account)}`,
      icon: <KeptAccountAvatar account={account} size='1rem' />,
      helper: keptAccountDetail(account),
      disabled: busy,
      // The list in the settings explains what went wrong.
      onClick: () =>
        void switchTo(account.subject).then(
          switched => switched || goTo(paths.profileSettings)(),
        ),
    })),
  ];

  return (
    <MoreContext value={{ triggerRef, unread }}>
      <Row gap='0' center data-testid='account-menu'>
        <AccountButton
          onClick={goTo(agent ? paths.profileSettings : paths.accountSettings)}
        />
        <DropdownMenu Trigger={MoreTrigger} items={items} searchable={false} />
        <AccountIconButton
          color='textLight'
          title={syncTitle}
          aria-label={syncTitle}
          data-testid='sidebar-sync-button'
          onClick={goToSync}
        >
          {getSyncIcon(syncActivity)}
        </AccountIconButton>
        <AccountIconButton
          color='textLight'
          title='Settings'
          aria-label='Settings'
          data-testid='sidebar-settings-button'
          onClick={goTo(paths.appSettings)}
        >
          <LuSettings />
        </AccountIconButton>
      </Row>
      {feedback.dialog}
    </MoreContext>
  );
}

function MoreTrigger({
  onClick,
  menuId,
  isActive,
  ref,
  id,
}: DropdownTriggerProps): JSX.Element {
  const { triggerRef, unread } = useContext(MoreContext);
  const combinedRef = useCombineRefs([ref, triggerRef]);

  return (
    <MoreButton
      type='button'
      color='textLight'
      id={id}
      ref={combinedRef}
      onClick={onClick}
      aria-haspopup='menu'
      aria-expanded={isActive}
      aria-controls={menuId}
      title='More'
      aria-label='More sidebar items'
      data-testid='sidebar-more-button'
    >
      <LuEllipsis size='1.125em' aria-hidden />
      {unread > 0 && <UnreadDot aria-hidden />}
    </MoreButton>
  );
}

function AccountButton({ onClick }: { onClick: () => void }) {
  const [agent] = useCurrentAgent();
  // `loading` from the snapshot: a plain read of the stable resource object
  // stays at what the first render saw.
  const { resource: agentResource, loading } = useResourceSnapshot(
    agent?.subject ?? unknownSubject,
  );
  // `useString`, not `agentResource.get(...)`: the resource object is stable
  // across renders, so the compiler caches a plain read of it and the row kept
  // the 'User' it first rendered, before the profile had loaded or after a
  // rename.
  const [agentName] = useString(agentResource, core.properties.name);
  // A local key without a profile name is a guest unless an account session
  // exists. Only say so once the account check settled with "none".
  const hasAccount = useHasManagedAccount();
  const linked = useIsLinkedToAccount();
  const accountAddress = useAccountAddress();
  const name = agent
    ? (agentName ??
      fallbackAccountName({
        loading,
        hasAccount,
        linked,
        email: accountAddress,
      }))
    : 'Sign in';

  return (
    <SideBarButton
      type='button'
      onClick={onClick}
      title={agent ? 'Profile' : 'Sign in'}
      data-testid='account-menu-trigger'
      data-signed-in={agent ? 'true' : undefined}
    >
      <SideBarMenuRowIcon>
        {agent ? (
          // Your own avatar, by the same precedence every other resource
          // row uses (icon image > emoji > class icon). `fallbackIcon`
          // keeps the plain person glyph for agents without a picture.
          <ResourceGlyph resource={agentResource} fallbackIcon={LuUser} />
        ) : (
          <LuUser />
        )}
      </SideBarMenuRowIcon>
      <SideBarMenuRowLabel title={name || undefined}>
        {name}
      </SideBarMenuRowLabel>
    </SideBarButton>
  );
}

/**
 * Offers "Install App" when the browser fires `beforeinstallprompt`. Returns
 * the install function and whether installing is possible.
 */
function useInstallPrompt(): [install: () => void, available: boolean] {
  const event = useRef<BeforeInstallPromptEvent | null>(null);
  const [available, setAvailable] = useState(false);

  const install = useCallback(() => {
    if (!event.current) {
      return;
    }

    event.current.prompt().then(result => {
      if (result.outcome === 'accepted') {
        setAvailable(false);
      }
    });
  }, []);

  useEffect(() => {
    const listener = (e: Event) => {
      e.preventDefault();
      setAvailable(true);
      event.current = e as unknown as BeforeInstallPromptEvent;
    };

    window.addEventListener('beforeinstallprompt', listener);

    return () => window.removeEventListener('beforeinstallprompt', listener);
  }, []);

  return [install, available];
}

const AccountIconButton = styled(SideBarIconButton)`
  --button-padding: 0.3em;
`;

const MoreButton = styled(AccountIconButton)`
  position: relative;

  &[aria-expanded='true'] {
    background-color: ${p => p.theme.colors.bg2};
  }
`;

const UnreadDot = styled.span`
  position: absolute;
  top: 0.125rem;
  inset-inline-end: 0.125rem;
  width: 0.5rem;
  height: 0.5rem;
  border-radius: 50%;
  background: ${p => p.theme.colors.main};
`;
