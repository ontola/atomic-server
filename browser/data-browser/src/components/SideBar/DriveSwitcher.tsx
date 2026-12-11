import { useEffect, useMemo, useState, type MouseEvent } from 'react';
import { lazyDriveSubjects } from '../../helpers/lazyDriveSubjects';
import { useDriveHostingStates } from '../../hooks/useDriveHostingStates';
import { server, useResources, useStore } from '@tomic/react';
import { FaCaretDown, FaGear, FaPlus, FaCloud } from 'react-icons/fa6';
import { useSettings } from '../../helpers/AppSettings';
import { constructOpenURL } from '../../helpers/navigation';
import { useAllDrives } from '../../hooks/useAllDrives';
import { useDriveHistory } from '../../hooks/useDriveHistory';
import { useDriveVisits } from '../../hooks/useDriveVisits';
import { usePrivateDrive } from '../../hooks/usePrivateDrive';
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
import { DriveGlyph, DriveSuffix, driveEntry } from '../Drives/DriveRow';
import { useDriveMenu } from '../Drives/DriveMenu';

const MAX_SHOWN_DRIVES = 10;

/**
 * Runs `open` once the picker has closed. A closing menu pops its Back entry
 * (`useBackToClose`), and that pop would close a menu opened before it lands.
 */
function afterMenuClosed(open: () => void) {
  let done = false;

  const run = () => {
    if (done) return;

    done = true;
    window.removeEventListener('popstate', run);
    open();
  };

  window.addEventListener('popstate', run);
  // Without a router there is no entry to pop.
  setTimeout(run, 300);
}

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
  const hosting = useDriveHostingStates();
  const navigate = useNavigateWithTransition();
  const { drive, setDrive, agent } = useSettings();
  const { privateDrive } = usePrivateDrive();
  const [, addToHistory] = useDriveHistory();
  const [, recordVisit] = useDriveVisits();
  // The same list, in the same order, as the Drives settings.
  const { drives, catalogNames } = useAllDrives();

  // Record a visit whenever the active drive changes (also via links).
  useEffect(() => {
    if (drive) recordVisit(drive);
  }, [drive, recordVisit]);

  const shownDrives = drives.slice(0, MAX_SHOWN_DRIVES);

  // The switcher is always mounted, so fetching here would hit every legacy
  // drive on every render. Only fetch once the menu has been opened; labels
  // fall back to the account catalog until then. The drives past the top 10
  // only show up while typing in the filter, and are never fetched: loading
  // every drive just to label it would defeat lazy loading of other drives.
  // Memoized: `useResources` needs a stable array.
  const store = useStore();
  const [opened, setOpened] = useState(false);
  const shownKey = shownDrives.join('\n');
  const fetchable = useMemo(
    () =>
      lazyDriveSubjects(shownDrives, {
        opened,
        isLocal: s => store.isUnhostedDrive(s),
        isLoaded: s => store.resources.has(store.normalizeSubject(s)),
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [shownKey, opened, store],
  );
  const shownDrivesMap = useResources(fetchable);
  const entries = drives.map(subject =>
    driveEntry({
      subject,
      resource: shownDrivesMap.get(subject),
      catalogName: catalogNames[subject],
      privateDrive,
      drive,
      hosting: hosting.state(subject),
    }),
  );
  const { openMenu, menu } = useDriveMenu(subject =>
    entries.find(e => e.subject === subject),
  );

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
      onContextMenu: (e: MouseEvent) => {
        const at = { clientX: e.clientX, clientY: e.clientY };
        afterMenuClosed(() => openMenu(entry.subject, at));
      },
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
        bindActive={active => {
          if (active) {
            setOpened(true);
            void hosting.refresh();
          }
        }}
      />
      {menu}
    </>
  );
}
