import { useEffect, useState } from 'react';
import { lazyDriveSubjects } from '../../helpers/lazyDriveSubjects';
import { driveDisplayName } from '../../helpers/driveDisplayName';
import { sameDrive } from '../../helpers/driveSubjects';
import { canonicalizeScheme } from '@tomic/lib';
import styled from 'styled-components';
import { useStableSubjects } from '../../hooks/useStableSubjects';
import { useDriveLists } from '../../hooks/useAllDrives';
import { useDriveHostingStates } from '../../hooks/useDriveHostingStates';
import { Resource, core, server, useResources, useStore } from '@tomic/react';
import {
  FaCaretDown,
  FaGear,
  FaHouse,
  FaPlus,
  FaSquareCheck,
  FaRegCircle,
  FaCloud,
} from 'react-icons/fa6';
import { useSettings } from '../../helpers/AppSettings';
import { constructOpenURL } from '../../helpers/navigation';
import { useDriveVisits } from '../../hooks/useDriveVisits';
import { paths } from '../../routes/paths';
import {
  type DropdownItem,
  DIVIDER,
  DropdownMenu,
} from '@tomic/resource-ui/components/Dropdown/index';
import { buildDefaultTrigger } from '@tomic/resource-ui/components/Dropdown/DefaultTrigger';
import type { DropdownTriggerComponent } from '@tomic/ui/components/Dropdown/DropdownTrigger';
import { useNewResourceUI } from '../forms/NewForm/useNewResourceUI';
import { useNavigateWithTransition } from '../../hooks/useNavigateWithTransition';

const MAX_SHOWN_DRIVES = 10;

const DefaultTrigger = buildDefaultTrigger(
  <FaCaretDown />,
  () => 'Switch Drive',
);

function getTitle(resource: Resource): string {
  return driveDisplayName(
    resource.get(core.properties.name) as string | undefined,
    resource.subject,
  );
}

/**
 * Quick-switch between the user's drives: private drive plus the 10 most recently
 * visited drives. The others are found by typing in the filter, and all of
 * them are listed in the Drive section of settings.
 */
export function DriveSwitcher({
  Trigger = DefaultTrigger,
  onSwitch,
}: {
  Trigger?: DropdownTriggerComponent;
  /** Called when a drive is picked, e.g. to close the mobile sidebar. */
  onSwitch?: () => unknown;
}) {
  const hosting = useDriveHostingStates();
  const badge = (subject: string) => (
    <HostingState>{hosting.states(subject)}</HostingState>
  );
  const navigate = useNavigateWithTransition();
  const { drive, setDrive, agent } = useSettings();
  const { privateDrive, myDrives, recentDrives, addToHistory, catalogName } =
    useDriveLists(5);

  const [driveVisits, recordVisit] = useDriveVisits();

  // Record a visit whenever the active drive changes (also via links).
  useEffect(() => {
    if (drive) recordVisit(drive);
  }, [drive, recordVisit]);

  // Keep the private drive pinned above the list, regardless of visit time.
  const merged = [
    ...myDrives.filter(subject => subject !== privateDrive),
    ...recentDrives,
  ];
  const visitTime = (subject: string) =>
    driveVisits[canonicalizeScheme(subject)] ?? 0;
  // Array.prototype.sort is stable, so ties keep their original order.
  const sortedDrives = merged.sort((a, b) => visitTime(b) - visitTime(a));
  const shownDrives = sortedDrives.slice(0, MAX_SHOWN_DRIVES);

  // The switcher is always mounted, so fetching here would hit every legacy
  // drive on every render. Only fetch once the menu has been opened; labels
  // fall back to the account catalog until then. Memoized: `useResources`
  // needs a stable array.
  const store = useStore();
  const [opened, setOpened] = useState(false);
  const fetchable = useStableSubjects(
    lazyDriveSubjects(shownDrives, {
      opened,
      isLocal: s => store.isUnhostedDrive(s),
      isLoaded: s => store.resources.has(store.normalizeSubject(s)),
    }),
  );
  const shownDrivesMap = useResources(fetchable);

  const switchTo = (subject: string) => {
    setDrive(subject);
    addToHistory(subject);
    recordVisit(subject);
    onSwitch?.();
    navigate(constructOpenURL(subject));
  };

  const createNewResource = useNewResourceUI();

  const items: DropdownItem[] = [
    ...(privateDrive
      ? [
          {
            id: privateDrive,
            label: 'Private drive',
            helper: 'Switch to your personal drive.',
            suffix: badge(privateDrive),
            disabled: false,
            onClick: (): void => switchTo(privateDrive),
            icon: sameDrive(privateDrive, drive) ? (
              <FaSquareCheck />
            ) : (
              <FaHouse />
            ),
          },
        ]
      : []),
    ...sortedDrives.map((subject, index) => {
      // Drives beyond the first ten are found by typing. Use the catalog
      // name for those so opening the menu doesn't fetch every drive.
      const searchOnly = index >= MAX_SHOWN_DRIVES;
      const resource = shownDrivesMap.get(subject);
      const label =
        !searchOnly && resource && !resource.error
          ? getTitle(resource)
          : driveDisplayName(catalogName(subject), subject);

      return {
        id: subject,
        suffix: searchOnly ? undefined : badge(subject),
        label,
        helper: `Switch to ${label}`,
        searchOnly,
        disabled: false,
        onClick: (): void => switchTo(subject),
        icon: sameDrive(subject, drive) ? <FaSquareCheck /> : <FaRegCircle />,
      };
    }),
    DIVIDER,
    {
      id: 'new-drive',
      label: 'New Drive',
      icon: <FaPlus />,
      helper: 'Create a new drive',
      onClick: (): void =>
        createNewResource(server.classes.drive, agent?.subject ?? ''),
      disabled: !agent,
    },
    {
      id: 'manage-drives',
      label: 'View all drives',
      icon: <FaGear />,
      helper: 'View and organize all your drives.',
      onClick: (): void => {
        void navigate(paths.driveSettings);
      },
    },
    {
      id: 'drive-hosting',
      label: 'Storage and hosting',
      icon: <FaCloud />,
      helper:
        'Local stays on your devices. Vault is encrypted backup. Server hosts a readable copy. Remote is another connected server.',
      onClick: () =>
        navigate(`${paths.sync}&drive=${encodeURIComponent(drive ?? '')}`),
    },
  ];

  return (
    <DropdownMenu
      Trigger={Trigger}
      items={items}
      bindActive={active => {
        if (active) {
          setOpened(true);
          void hosting.refresh();
        }
      }}
    />
  );
}

const HostingState = styled.span`
  margin-left: auto;
  font-size: 0.75rem;
  color: ${p => p.theme.colors.textLight};
  white-space: nowrap;
`;
