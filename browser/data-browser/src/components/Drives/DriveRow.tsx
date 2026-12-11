import { styled } from 'styled-components';
import { core, type Resource } from '@tomic/react';
import {
  FaCheck,
  FaEllipsisVertical,
  FaHardDrive,
  FaHouse,
} from 'react-icons/fa6';
import { ResourceGlyph } from '@tomic/resource-ui/components/ResourceGlyph';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { driveDisplayName } from '../../helpers/driveDisplayName';
import type { DriveHostingKind } from '../../helpers/managed/driveHostingState';
import { FavoriteButton } from './FavoriteButton';
import { PrivateDriveBadge } from './PrivateDriveBadge';

import type { JSX, MouseEvent } from 'react';

/** What the drive picker and the Drives settings both show for one drive. */
export interface DriveEntry {
  subject: string;
  /** Absent while the picker has not fetched the drive yet. */
  resource?: Resource;
  label: string;
  /** The drive could not be loaded: shown muted, and still removable. */
  unavailable: boolean;
  isPrivate: boolean;
  /** The drive the app is on. */
  selected: boolean;
  hosting: { kind: DriveHostingKind; label: string };
}

/** One drive's entry, from whatever of it is known on this device. */
export function driveEntry({
  subject,
  resource,
  catalogName,
  privateDrive,
  drive,
  hosting,
}: {
  subject: string;
  resource?: Resource;
  catalogName?: string;
  privateDrive?: string;
  drive?: string;
  hosting: DriveEntry['hosting'];
}): DriveEntry {
  const unavailable = !!resource?.error;
  const name =
    resource && !unavailable
      ? (resource.get(core.properties.name) as string | undefined)
      : undefined;

  return {
    subject,
    resource: unavailable ? undefined : resource,
    label: driveDisplayName(name || catalogName, subject),
    unavailable,
    isPrivate: subject === privateDrive,
    selected: subject === drive,
    hosting,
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

/** Private badge, where the drive is hosted, and a check on the current one. */
export function DriveSuffix({ entry }: { entry: DriveEntry }): JSX.Element {
  return (
    <Suffix>
      {entry.isPrivate && <PrivateDriveBadge />}
      {entry.unavailable ? (
        <span title='This drive could not be opened on this device.'>
          Unavailable
        </span>
      ) : (
        <span data-testid='drive-hosting' data-kind={entry.hosting.kind}>
          <Dot $kind={entry.hosting.kind} aria-hidden />
          {entry.hosting.label}
        </span>
      )}
      {entry.selected && <FaCheck aria-label='Current drive' />}
    </Suffix>
  );
}

interface DriveRowProps {
  entry: DriveEntry;
  onClick: (subject: string) => void;
  /** Opens the drive's menu, at the pointer or at the "more" button. */
  onMenu: (subject: string, event: MouseEvent) => void;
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
      onContextMenu={e => onMenu(entry.subject, e)}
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
      {/* Not for the private drive: it is not in the list by choice, and a
          star that removes your home is a trap. */}
      {!entry.isPrivate && <FavoriteButton subject={entry.subject} />}
      <IconButton
        title='More'
        data-testid='drive-row-menu'
        onClick={e => onMenu(entry.subject, e)}
      >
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

const Dot = styled.span<{ $kind: DriveHostingKind }>`
  display: inline-block;
  width: 0.5rem;
  height: 0.5rem;
  margin-right: 0.35rem;
  border-radius: 50%;
  background-color: ${p =>
    ({
      server: p.theme.colors.success,
      remote: p.theme.colors.main,
      local: p.theme.colors.textLight,
      problem: p.theme.colors.warning,
    })[p.$kind]};
`;
