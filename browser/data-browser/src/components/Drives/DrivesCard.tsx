import {
  core,
  getMessageForErrorType,
  useResourceSnapshot,
  useStore,
  useString,
} from '@tomic/react';
import { styled } from 'styled-components';
import {
  FaRegCircle,
  FaRegCircleDot,
  FaXmark,
  FaRegStar,
  FaStar,
} from 'react-icons/fa6';
import { type KeyboardEvent } from 'react';
import { ResourceGlyph } from '@tomic/resource-ui/components/ResourceGlyph';
import { Card } from '@tomic/ui/components/Card';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { LoaderInline } from '@tomic/ui/components/Loader';
import { useSettings } from '../../helpers/AppSettings';
import { sameDrive } from '../../helpers/driveSubjects';
import { driveDisplayName } from '../../helpers/driveDisplayName';
import { PrivateDriveBadge } from './PrivateDriveBadge';

interface Props {
  drives: string[];
  getLabel?: (subject: string) => string | undefined;
  testId?: string;
  privateDrive?: string;
  favorite: (
    subject: string,
  ) => { saved: boolean; toggle: () => void } | undefined;
  onDriveSelect: (drive: string) => void;
  onDriveRemove?: (drive: string) => void;
}

// Arrow keys move focus between names. Switching a workspace leaves settings,
// so wait for an explicit Enter, Space or click.
function focusDrive(e: KeyboardEvent<HTMLDivElement>) {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  const rows = Array.from(
    e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
  );
  const index = rows.indexOf(e.target as HTMLButtonElement);
  if (index < 0) return;
  e.preventDefault();
  const next = index + (e.key === 'ArrowDown' ? 1 : -1);
  rows[(next + rows.length) % rows.length].focus();
}

export function DrivesCard({
  drives,
  getLabel,
  testId,
  privateDrive,
  favorite,
  onDriveSelect,
  onDriveRemove,
}: Props) {
  const { drive } = useSettings();
  const store = useStore();

  if (!drives.length) return <span data-testid={testId}>Nothing to show</span>;

  return (
    <ContainerCard
      data-testid={testId}
      role='radiogroup'
      aria-label='Drives'
      onKeyDown={focusDrive}
    >
      {drives.map(subject => {
        const selected = sameDrive(subject, drive);
        const star = favorite(subject);
        // Keep account-only entries usable without contacting their servers.
        const label = getLabel?.(subject);
        const useCatalog =
          label &&
          !store.resources.get(store.normalizeSubject(subject))?.isReady();

        return (
          <DriveRow key={subject}>
            <Choice
              type='button'
              role='radio'
              aria-checked={selected}
              $selected={selected}
              onClick={() => onDriveSelect(subject)}
            >
              {selected ? <FaRegCircleDot /> : <FaRegCircle />}
              <Name>
                {useCatalog ? label : <DriveName subject={subject} />}
              </Name>
              {sameDrive(subject, privateDrive) && <PrivateDriveBadge />}
            </Choice>
            <Actions>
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
              {onDriveRemove && (
                <IconButton
                  title='Remove drive from list'
                  onClick={() => onDriveRemove(subject)}
                >
                  <FaXmark />
                </IconButton>
              )}
            </Actions>
          </DriveRow>
        );
      })}
    </ContainerCard>
  );
}

// A drive name is already part of a button. It must not be another link.
function DriveName({ subject }: { subject: string }) {
  const { resource, loading, error } = useResourceSnapshot(subject, {
    allowIncomplete: true,
  });
  const [name] = useString(resource, core.properties.name);
  if (loading && !name) return <LoaderInline>Loading...</LoaderInline>;
  if (error && !name)
    return <span title={error.message}>{getMessageForErrorType(error)}</span>;
  const label = driveDisplayName(name, subject);

  return (
    <span title={label}>
      <ResourceGlyph resource={resource} requireCustom />
      {label}
    </span>
  );
}

const ContainerCard = styled(Card)`
  padding: 0;
  overflow: hidden;
`;

const DriveRow = styled.div`
  display: flex;
  align-items: center;
  & + & {
    border-top: 1px solid ${p => p.theme.colors.bg2};
  }
  padding-right: 0.5rem;

  &:hover {
    background-color: ${p => p.theme.colors.bg1};
  }
`;

const Choice = styled.button<{ $selected: boolean }>`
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

  svg {
    flex-shrink: 0;
    color: ${p =>
      p.$selected ? p.theme.colors.main : p.theme.colors.textLight};
  }

  &:focus-visible {
    outline: 2px solid ${p => p.theme.colors.main};
    outline-offset: -2px;
  }
`;

const Name = styled.span`
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
`;

const Actions = styled.div`
  display: flex;
  align-items: center;
  gap: 0.25rem;
  flex-shrink: 0;
`;
