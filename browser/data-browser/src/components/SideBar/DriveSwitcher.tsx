import { useEffect, useState, type MouseEvent } from 'react';
import { server } from '@tomic/react';
import { FaGear, FaPlus, FaCloud } from 'react-icons/fa6';
import { useSettings } from '../../helpers/AppSettings';
import { constructOpenURL } from '../../helpers/navigation';
import { useDriveVisits } from '../../hooks/useDriveVisits';
import { paths } from '../../routes/paths';
import {
  type DropdownItem,
  DIVIDER,
  DropdownMenu,
} from '@tomic/resource-ui/components/Dropdown/index';
import type { DropdownTriggerComponent } from '@tomic/ui/components/Dropdown/DropdownTrigger';
import { useNewResourceUI } from '../forms/NewForm/useNewResourceUI';
import { useNavigateWithTransition } from '../../hooks/useNavigateWithTransition';
import { DriveGlyph, DriveSuffix, useDriveEntries } from '../Drives/DriveRow';
import { DriveLoading } from '../Drives/DriveLoading';
import { useDriveMenu } from '../Drives/DriveMenu';

const MAX_SHOWN_DRIVES = 10;

/**
 * Quick-switch between the user's drives: the first 10 of the list the Drives
 * settings show (private drive, then most recently visited). The others are
 * found by typing in the filter. Right-click a drive to remove it.
 */
export function DriveSwitcher({
  Trigger,
  onSwitch,
  onSelect,
}: {
  Trigger: DropdownTriggerComponent;
  /** Close the mobile sidebar before navigating away from the menu. */
  onSwitch?: () => unknown;
  /** Called after switching, instead of opening the drive. */
  onSelect?: (subject: string) => void;
}) {
  const navigate = useNavigateWithTransition();
  const { drive, setDrive, agent } = useSettings();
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

  const open = (path: string) => {
    onSwitch?.();
    void navigate(path);
  };

  const switchTo = (subject: string) => {
    setDrive(subject);

    if (onSelect) {
      onSelect(subject);

      return;
    }

    open(constructOpenURL(subject));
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
        void createNewResource(server.classes.drive, agent?.subject ?? ''),
      disabled: !agent,
    },
    {
      id: 'manage-drives',
      label: 'View all drives',
      icon: <FaGear />,
      helper: 'View and organize all your drives.',
      onClick: () => open(paths.driveSettings),
    },
    {
      id: 'drive-hosting',
      label: 'Storage and hosting',
      icon: <FaCloud />,
      helper:
        'Local stays on your devices. Vault is encrypted backup. Cloud server hosts a readable copy. Any other name is the server that hosts the drive.',
      onClick: () =>
        open(`${paths.sync}&drive=${encodeURIComponent(drive ?? '')}`),
    },
  ];

  return (
    <>
      <DropdownMenu
        Trigger={Trigger}
        items={items}
        loadingStatus={
          loading || syncing
            ? close => (
                <DriveLoading
                  list
                  place='menu'
                  syncing={syncing}
                  onNavigate={() => {
                    close();
                    onSwitch?.();
                  }}
                />
              )
            : undefined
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
