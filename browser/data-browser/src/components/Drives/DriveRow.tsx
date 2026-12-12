import { styled } from 'styled-components';
import { useMemo, type JSX, type MouseEvent } from 'react';
import { core, useResources, useStore } from '@tomic/react';
import { canonicalizeScheme } from '@tomic/lib';
import {
  FaCheck,
  FaEllipsisVertical,
  FaHardDrive,
  FaHouse,
} from 'react-icons/fa6';
import { ResourceGlyph } from '@tomic/resource-ui/components/ResourceGlyph';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { useSettings } from '../../helpers/AppSettings';
import { driveDisplayName } from '../../helpers/driveDisplayName';
import { lazyDriveSubjects } from '../../helpers/lazyDriveSubjects';
import { isOriginWithoutNode } from '../../helpers/originNode';
import { useAllDrives } from '../../hooks/useAllDrives';
import { useDriveHostingStates } from '../../hooks/useDriveHostingStates';
import { useDriveActivity } from './DriveLoading';
import { DriveSyncDetails } from './DriveSyncDetails';
import { FavoriteButton } from './FavoriteButton';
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
  const { drives, catalog, privateDrive, loading } = useAllDrives();
  const { syncing, status } = useDriveActivity();
  const hosting = useDriveHostingStates(opened);
  const firstKey = drives.slice(0, fetchFirst).join('\n');
  // Memoized: `useResources` needs a stable array.
  const fetchable = useMemo(
    () =>
      lazyDriveSubjects(firstKey ? firstKey.split('\n') : [], {
        opened,
        isLocal: s => store.isUnhostedDrive(s),
        isLoaded: s => store.resources.has(store.normalizeSubject(s)),
      }),
    [firstKey, opened, store],
  );
  const resources = useResources(fetchable);

  const entries = drives.map(subject => {
    const resource = resources.get(subject);
    const { lastBackupAt, embedded, ...placement } = hosting.state(subject);
    const sync =
      opened &&
      store.isLiveSyncedDrive(subject) &&
      !isOriginWithoutNode(status.serverUrl)
        ? store.getDriveSyncStatus(subject, status)
        : undefined;
    const unavailable = !!resource?.error;
    const name = unavailable
      ? undefined
      : (resource?.get(core.properties.name) as string | undefined);

    return {
      subject,
      // Absent while not fetched, or when it could not be loaded: then the
      // row is muted, and still removable.
      resource: unavailable ? undefined : resource,
      label: driveDisplayName(
        name || catalog.find(e => e.drive_subject === subject)?.drive_name,
        subject,
      ),
      unavailable,
      sync,
      embedded,
      lastBackupAt,
      isPrivate: subject === privateDrive,
      selected:
        !!drive && canonicalizeScheme(subject) === canonicalizeScheme(drive),
      hosting: unavailable
        ? {
            kind: 'problem' as const,
            label: 'Unavailable',
            hint: 'This drive could not be loaded.',
            known: false,
          }
        : placement,
    };
  });

  return {
    entries,
    syncing,
    loading: loading || entries.some(entry => entry.resource?.loading),
  };
}

/** The drive's own logo or emoji, else a drive (or, for the private drive, a
 *  house) icon. */
export function DriveGlyph({ entry }: { entry: DriveEntry }): JSX.Element {
  const Fallback = entry.isPrivate ? FaHouse : FaHardDrive;

  return (
    <Glyph>
      {entry.resource ? (
        <ResourceGlyph resource={entry.resource} fallbackIcon={Fallback} />
      ) : (
        <Fallback />
      )}
    </Glyph>
  );
}

/** Both lists show the same status, even when the name comes from the catalog. */
export function DriveSummary({
  entry,
  compact = false,
}: {
  entry: DriveEntry;
  compact?: boolean;
}): JSX.Element {
  return (
    <Summary $compact={compact}>
      <Heading>
        <Name>{entry.label}</Name>
        <Suffix>
          {entry.isPrivate && <PrivateDriveBadge />}
          <HostingTag hosting={entry.hosting} />
          {entry.selected && <FaCheck aria-label='Current drive' />}
        </Suffix>
      </Heading>
      <DriveSyncDetails entry={entry} />
    </Summary>
  );
}

interface DriveRowProps {
  entry: DriveEntry;
  onClick: (subject: string) => void;
  /** Opens the drive's menu, at the pointer or at the "more" button. */
  onMenu: (entry: DriveEntry, event: MouseEvent) => void;
}

/**
 * One drive in the Drives settings: the same glyph, name and suffix as in the
 * drive picker. The row is the control; right-click (or the more button)
 * opens the drive's menu.
 */
export function DriveRow({ entry, onClick, onMenu }: DriveRowProps) {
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
        <DriveSummary entry={entry} />
      </Choice>
      {/* Not for the private drive: it is not in the list by choice, and a
          star that removes your home is a trap. */}
      {!entry.isPrivate && <FavoriteButton subject={entry.subject} />}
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
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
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

const Glyph = styled.span`
  display: inline-flex;
  flex: none;
`;

const Summary = styled.span<{ $compact: boolean }>`
  display: grid;
  gap: 0.25rem;
  min-width: 0;
  max-width: 100%;
  width: ${p => (p.$compact ? 'min(20rem, 100vw - 5rem)' : 'auto')};
  container-type: inline-size;
`;

const Heading = styled.span`
  display: flex;
  align-items: center;
  gap: 0.25rem 0.6rem;
  min-width: 0;

  @container (max-width: 17rem) {
    flex-direction: column;
    align-items: stretch;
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
  flex-wrap: wrap;
  font-size: 0.75rem;
  color: var(--menu-item-fg, ${p => p.theme.colors.textLight});

  svg {
    color: var(--menu-item-fg, ${p => p.theme.colors.main});
  }
`;
