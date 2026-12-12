import { useEffect, useState, type MouseEvent } from 'react';
import { server } from '@tomic/react';
import { FaCaretDown, FaGear, FaPlus, FaCloud } from 'react-icons/fa6';
import { useSettings } from '../../helpers/AppSettings';
import { constructOpenURL } from '../../helpers/navigation';
import { useDriveHistory } from '../../hooks/useDriveHistory';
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
import { DriveGlyph, DriveSuffix, useDriveEntries } from '../Drives/DriveRow';
import { DriveLoading } from '../Drives/DriveLoading';
import { useDriveMenu } from '../Drives/DriveMenu';

const MAX_SHOWN_DRIVES = 10;

const DefaultTrigger = buildDefaultTrigger(
  <FaCaretDown />,
  () => 'Switch Drive',
);

/**
 * Quick-switch between the user's drives: the first 10 of the list the Drives
 * settings show (private drive, then most recently visited). The others are
 * found by typing in the filter. Right-click a drive to remove it.
 */
export function DriveSwitcher({
  Trigger = DefaultTrigger,
  onSwitch,
}: {
  Trigger?: DropdownTriggerComponent;
  /** Called when a drive is picked, e.g. to close the mobile sidebar. */
  onSwitch?: () => unknown;
}) {
  const navigate = useNavigateWithTransition();
  const { drive, setDrive, agent } = useSettings();
  const [, addToHistory] = useDriveHistory();
  const [, recordVisit] = useDriveVisits();

  // Record a visit whenever the active drive changes (also via links).
  useEffect(() => {
    if (drive) recordVisit(drive);
  }, [drive, recordVisit]);

  // The switcher is always mounted: fetch its drives only once it has been
  // opened, and never the ones past the top 10 (shown only when filtering).
  const [opened, setOpened] = useState(false);
  const { entries, refreshHosting, loading, syncing } = useDriveEntries(
    opened,
    MAX_SHOWN_DRIVES,
  );
  const { openMenu, menu } = useDriveMenu();

  const switchTo = (subject: string) => {
    setDrive(subject);
    addToHistory(subject);
    recordVisit(subject);
    onSwitch?.();
    navigate(constructOpenURL(subject));
  };

  const createNewResource = useNewResourceUI();

  const items: DropdownItem[] = [
    ...entries.map((entry, i) => ({
      id: entry.subject,
      label: entry.label,
      helper: `Switch to ${entry.label}`,
      icon: <DriveGlyph entry={entry} />,
      suffix: <DriveSuffix entry={entry} />,
      searchOnly: i >= MAX_SHOWN_DRIVES,
      onClick: (): void => switchTo(entry.subject),
      onContextMenu: (e: MouseEvent) => openMenu(entry, e),
    })),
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
        'Local stays on your devices. Vault is encrypted backup. Cloud server hosts a readable copy. Remote is another connected server.',
      onClick: () =>
        navigate(`${paths.sync}&drive=${encodeURIComponent(drive ?? '')}`),
    },
  ];

  return (
    <>
      <DropdownMenu
        Trigger={Trigger}
        items={items}
        loadingStatus={
          (loading || syncing) && <DriveLoading list syncing={syncing} />
        }
        bindActive={active => {
          if (active) {
            setOpened(true);
            void refreshHosting();
          }
        }}
      />
      {menu}
    </>
  );
}
