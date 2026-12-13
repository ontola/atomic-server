import { styled } from 'styled-components';
import { useMemo, type JSX, type MouseEvent } from 'react';
import { core, useResources, useStore } from '@tomic/react';
import { canonicalIdentifier, canonicalizeScheme } from '@tomic/lib';
import {
  FaArrowsRotate,
  FaCheck,
  FaCircleExclamation,
  FaClock,
  FaEllipsisVertical,
} from 'react-icons/fa6';
import { DriveIcon } from './DriveIcon';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { useSettings } from '../../helpers/AppSettings';
import { driveDisplayName } from '../../helpers/driveDisplayName';
import { lazyDriveSubjects } from '../../helpers/lazyDriveSubjects';
import { isOriginWithoutNode } from '../../helpers/originNode';
import { useAllDrives } from '../../hooks/useAllDrives';
import { useDriveHostingStates } from '../../hooks/useDriveHostingStates';
import { useDriveActivity } from './DriveLoading';
import { useDriveSyncLabels } from './useDriveSyncLabels';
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
  const { syncFacts, backupFact } = useDriveSyncLabels();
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

  const metadata = new Map(
    catalog.map(row => [canonicalIdentifier(row.drive_subject), row]),
  );
  const entries = drives.map(subject => {
    const saved = metadata.get(canonicalIdentifier(subject));
    // Search results beyond the top ten may already have a logo in memory.
    const resource =
      resources.get(subject) ??
      store.resources.get(store.normalizeSubject(subject));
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

    const location = unavailable
      ? {
          kind: 'problem' as const,
          label: 'Unavailable',
          hint: 'This drive could not be loaded.',
          known: false,
        }
      : placement;
    const hint = [
      location.label,
      ...(sync && !unavailable ? syncFacts(sync, embedded) : []),
      backupFact(lastBackupAt),
    ]
      .filter(Boolean)
      .join('\n');

    return {
      subject,
      // Absent while not fetched, or when it could not be loaded: then the
      // row is muted, and still removable.
      resource: unavailable ? undefined : resource,
      label: driveDisplayName(name || saved?.drive_name, subject),
      catalogEmoji: saved?.drive_emoji?.trim() || undefined,
      unavailable,
      sync,
      hint,
      isPrivate: subject === privateDrive,
      selected:
        !!drive && canonicalizeScheme(subject) === canonicalizeScheme(drive),
      hosting: location,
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
  const { sync } = entry;
  const problem =
    entry.hosting.kind === 'problem' || sync?.error || sync?.blockedCount;
  const Marker = problem
    ? FaCircleExclamation
    : sync?.syncing
      ? FaArrowsRotate
      : sync?.pendingDirtyCount
        ? FaClock
        : null;

  return (
    <Glyph aria-hidden>
      <DriveIcon
        resource={entry.resource}
        isPrivate={entry.isPrivate}
        catalogEmoji={entry.catalogEmoji}
      />
      {Marker && (
        <MarkerIcon $problem={!!problem}>
          <Marker />
        </MarkerIcon>
      )}
    </Glyph>
  );
}

interface DriveRowProps {
  entry: DriveEntry;
  onClick: (subject: string) => void;
  /** Opens the drive's menu, at the pointer or at the "more" button. */
  onMenu: (entry: DriveEntry, event: MouseEvent) => void;
}

/**
 * Drive management keeps the private and hosting labels. Sync details are
 * available on hover, just as in the switcher.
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
        title={entry.hint}
        onClick={() => onClick(entry.subject)}
      >
        <DriveGlyph entry={entry} />
        <Heading>
          <Name>{entry.label}</Name>
          <Suffix>
            {entry.isPrivate && <PrivateDriveBadge />}
            <HostingTag hosting={entry.hosting} />
            {entry.selected && <FaCheck aria-label='Current drive' />}
          </Suffix>
        </Heading>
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
  container-type: inline-size;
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
  position: relative;
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 1.2em;
  height: 1.2em;
  line-height: 1;
`;

const MarkerIcon = styled.span<{ $problem: boolean }>`
  position: absolute;
  right: -0.22em;
  bottom: -0.22em;
  display: inline-flex;
  border-radius: 50%;
  font-size: 0.72em;
  background: ${p => p.theme.colors.bgBody};
  box-shadow: 0 0 0 1px ${p => p.theme.colors.bgBody};

  && svg {
    color: ${p => (p.$problem ? p.theme.colors.alert : p.theme.colors.main)};
  }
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
