import { styled } from 'styled-components';
import { type JSX, type MouseEvent } from 'react';
import { core, useResources, useStore } from '@tomic/react';
import { isRunningInTauri } from '../../helpers/tauri';
import { sameDrive } from '../../helpers/driveSubjects';
import {
  FaCheck,
  FaEllipsisVertical,
  FaHardDrive,
  FaHouse,
  FaStar,
  FaRegStar,
} from 'react-icons/fa6';
import { ResourceGlyph } from '@tomic/resource-ui/components/ResourceGlyph';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { useSettings } from '../../helpers/AppSettings';
import { driveDisplayName } from '../../helpers/driveDisplayName';
import { lazyDriveSubjects } from '../../helpers/lazyDriveSubjects';
import { useAllDrives } from '../../hooks/useAllDrives';
import { useDriveHostingStates } from '../../hooks/useDriveHostingStates';
import { useStableSubjects } from '../../hooks/useStableSubjects';
import { useSharedPartName } from '../../hooks/useSharedPartName';
import { useDriveActivity } from './DriveLoading';
import { HostingTag } from './HostingTag';
import { PrivateDriveBadge } from './PrivateDriveBadge';

/** What the drive picker and the Drives settings both show for one drive. */
export type DriveEntry = ReturnType<typeof useDriveEntries>['entries'][number];

/**
 * Every drive this person has ({@link useAllDrives}), as the drive picker and
 * the Drives settings show them. Only the first `fetchFirst` drives are
 * fetched, and only once `opened` (see {@link lazyDriveSubjects}); the others
 * are labelled from the account catalog.
 */
export function useDriveEntries(opened = true, fetchFirst = Infinity) {
  const store = useStore();
  const { drive } = useSettings();
  const {
    drives,
    privateDrive,
    loading,
    catalogName,
    favorite,
    canPutBack,
    removedDrives,
    putBack,
  } = useAllDrives();
  const { syncing } = useDriveActivity();
  const hosting = useDriveHostingStates();
  // A named catalog entry needs no speculative GET on the current node.
  // That node may be the embedded server or another team's Cloud Server.
  const visible = drives
    .slice(0, fetchFirst)
    .filter(
      subject =>
        !isRunningInTauri() ||
        sameDrive(subject, drive) ||
        !catalogName(subject) ||
        store.resources.get(store.normalizeSubject(subject))?.isReady(),
    );
  const fetchable = useStableSubjects(
    lazyDriveSubjects(visible, {
      opened,
      isLocal: s => store.isUnhostedDrive(s),
      isLoaded: s => store.resources.has(store.normalizeSubject(s)),
    }),
  );
  const resources = useResources(fetchable);
  const sharedPartName = useSharedPartName();

  const entries = drives.map(subject => {
    const resource = resources.get(subject);
    // A drive whose root is not readable, but part of which was shared with
    // this person, goes by that shared part's name (#2992).
    const sharedName = resource?.error ? sharedPartName(subject) : undefined;
    const unavailable = !!resource?.error && !sharedName;
    const name = resource?.error
      ? sharedName
      : (resource?.get(core.properties.name) as string | undefined);

    return {
      subject,
      // Absent while not fetched, or when it could not be loaded: then the
      // row is muted, and still removable.
      resource: resource?.error ? undefined : resource,
      label: driveDisplayName(name || catalogName(subject), subject),
      unavailable,
      isPrivate: sameDrive(subject, privateDrive),
      canPutBack,
      selected: sameDrive(subject, drive),
      hosting: unavailable
        ? {
            kind: 'problem' as const,
            label: 'Unavailable',
            hint: 'This drive could not be loaded.',
            known: false,
          }
        : hosting.state(subject),
    };
  });

  return {
    entries,
    favorite,
    removedDrives,
    putBack,
    syncing,
    loading: loading || entries.some(entry => entry.resource?.loading),
    refreshHosting: hosting.refresh,
  };
}

/** The drive's own logo or emoji, else a drive (or, for the private drive, a
 *  house) icon. */
export function DriveGlyph({ entry }: { entry: DriveEntry }): JSX.Element {
  const Fallback = entry.isPrivate ? FaHouse : FaHardDrive;

  return entry.resource ? (
    <ResourceGlyph resource={entry.resource} fallbackIcon={Fallback} />
  ) : (
    <Fallback />
  );
}

/** Personal badge, where the drive is hosted, and a check on the current one. */
export function DriveSuffix({ entry }: { entry: DriveEntry }): JSX.Element {
  return (
    <Suffix>
      {entry.isPrivate && <PrivateDriveBadge />}
      <HostingTag hosting={entry.hosting} />
      {entry.selected && <FaCheck aria-label='Current drive' />}
    </Suffix>
  );
}

interface DriveRowProps {
  entry: DriveEntry;
  star: { saved: boolean; toggle: () => void } | undefined;
  onClick: (subject: string) => void;
  /** Opens the drive's menu, at the pointer or at the "more" button. */
  onMenu: (entry: DriveEntry, event: MouseEvent) => void;
}

/**
 * One drive in the Drives settings: the same glyph, name and suffix as in the
 * drive picker. The row is the control; right-click (or the more button)
 * opens the drive's menu.
 */
export function DriveRow({ entry, star, onClick, onMenu }: DriveRowProps) {
  return (
    <Wrapper
      data-drive={entry.subject}
      $muted={entry.unavailable}
      onContextMenu={e => onMenu(entry, e)}
    >
      <Choice
        type='button'
        role='radio'
        aria-checked={entry.selected}
        onClick={() => onClick(entry.subject)}
      >
        <DriveGlyph entry={entry} />
        <Name>{entry.label}</Name>
        <DriveSuffix entry={entry} />
      </Choice>
      {star && (
        <IconButton
          type='button'
          color='main'
          aria-label='Save drive'
          aria-pressed={star.saved}
          title={star.saved ? 'Unsave drive' : 'Save drive'}
          onClick={star.toggle}
        >
          {star.saved ? <FaStar /> : <FaRegStar />}
        </IconButton>
      )}
      <IconButton title='More' onClick={e => onMenu(entry, e)}>
        <FaEllipsisVertical />
      </IconButton>
    </Wrapper>
  );
}

const Wrapper = styled.div<{ $muted: boolean }>`
  display: flex;
  align-items: center;
  gap: 0.25rem;
  /* Padding only on the right: the choice pays its own leading space, so its
     hover state starts at the card's edge rather than inside a gutter. */
  padding-right: 0.5rem;
  color: ${p => (p.$muted ? p.theme.colors.textLight : 'inherit')};

  &:hover {
    background-color: ${p => p.theme.colors.bg1};
  }
`;

const Choice = styled.button`
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 0.6rem;
  background: none;
  border: none;
  padding: 0.5rem 0.75rem;
  cursor: pointer;
  color: inherit;
  font-size: inherit;
  text-align: left;

  &:focus-visible {
    outline: 2px solid ${p => p.theme.colors.main};
    outline-offset: -2px;
  }
`;

const Name = styled.span`
  flex: 1;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
`;

const Suffix = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  margin-left: auto;
  font-size: 0.75rem;
  color: ${p => p.theme.colors.textLight};
  white-space: nowrap;

  svg {
    color: ${p => p.theme.colors.main};
  }
`;
