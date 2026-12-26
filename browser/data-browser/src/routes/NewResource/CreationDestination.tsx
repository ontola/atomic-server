import { createContext, useContext, type JSX } from 'react';
import { styled } from 'styled-components';
import { LuChevronsUpDown } from 'react-icons/lu';
import { Row } from '@tomic/ui/components/Row';
import { ButtonClean } from '@tomic/ui/components/Button';
import type { DropdownTriggerProps } from '@tomic/ui/components/Dropdown/DropdownTrigger';
import { DriveSwitcher } from '../../components/SideBar/DriveSwitcher';
import { useDrivePresentation } from '../../components/Drives/useDrivePresentation';
import { sameDrive } from '../../helpers/driveSubjects';
import { isEmbedded } from '../../helpers/embedMode';
import { ResourceInline } from '../../views/ResourceInline';

/** For the trigger, which the menu renders itself. */
const ShownDrive = createContext('');

/** Where the new thing goes: the drive, which can be switched here, and the
 * folder or other parent inside it. */
export function CreationDestination({
  destination,
  drive,
  onDriveChange,
}: {
  destination: string;
  /** The drive `destination` is in, not always the open one. Undefined while
   * it is being looked up. */
  drive: string | undefined;
  onDriveChange: (drive: string) => void;
}): JSX.Element {
  // The Flutter app has a drive picker of its own.
  const canSwitch = !!drive && !isEmbedded();

  return (
    <Destination>
      <span>In</span>
      {canSwitch && (
        <ShownDrive value={drive}>
          <DriveSwitcher Trigger={DriveTrigger} onSelect={onDriveChange} />
        </ShownDrive>
      )}
      {canSwitch && !sameDrive(destination, drive) && (
        <span aria-hidden>/</span>
      )}
      {(!canSwitch || !sameDrive(destination, drive)) && (
        <ResourceInline subject={destination} />
      )}
    </Destination>
  );
}

function DriveTrigger({
  onClick,
  menuId,
  isActive,
  ref,
  id,
}: DropdownTriggerProps) {
  const { label } = useDrivePresentation(useContext(ShownDrive));

  return (
    <DriveButton
      type='button'
      id={id}
      ref={ref}
      aria-controls={menuId}
      aria-expanded={isActive}
      aria-haspopup='menu'
      aria-label={`Create in another drive, now ${label}`}
      title='Create in another drive'
      onClick={onClick}
    >
      <DriveName>{label}</DriveName>
      <LuChevronsUpDown aria-hidden />
    </DriveButton>
  );
}

const Destination = styled(Row)`
  align-items: center;
  flex-wrap: wrap;
  color: ${p => p.theme.colors.textLight};
  gap: 0.45rem;
`;

const DriveButton = styled(ButtonClean)`
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  min-width: 0;
  max-width: 100%;
  padding: 0.25rem 0.5rem;
  margin-inline-start: -0.25rem;
  border-radius: ${p => p.theme.radius};
  color: ${p => p.theme.colors.main};

  svg {
    flex-shrink: 0;
    font-size: 0.85rem;
  }

  &:hover,
  &:focus-visible,
  &[aria-expanded='true'] {
    background: ${p => p.theme.colors.bg1};
  }
`;

const DriveName = styled.span`
  min-width: 0;
  max-width: 16rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`;
