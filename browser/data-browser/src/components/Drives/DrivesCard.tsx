import { Card } from '../../components/Card';
import { useResources } from '@tomic/react';
import { styled } from 'styled-components';
import { useSettings } from '../../helpers/AppSettings';
import { useDriveHostingStates } from '../../hooks/useDriveHostingStates';
import { useAllDrives } from '../../hooks/useAllDrives';
import { usePrivateDrive } from '../../hooks/usePrivateDrive';
import { DriveRow, driveEntry } from './DriveRow';
import { useDriveMenu } from './DriveMenu';

import type { JSX } from 'react';

/**
 * Every drive this person has, in the drive picker's order and with the
 * picker's labels: the picker shows the first ten of this same list.
 *
 * Lays out its own rows rather than reaching for CardRow, which is built for
 * blocks of content and pads accordingly — two rows of one word each came out
 * taller than the heading above them.
 */
export function DrivesCard({
  onDriveSelect,
}: {
  onDriveSelect: (drive: string) => void;
}): JSX.Element {
  const { drive } = useSettings();
  const { privateDrive } = usePrivateDrive();
  const { drives, catalogNames } = useAllDrives();
  const resources = useResources(drives);
  const hosting = useDriveHostingStates();
  const entries = drives.map(subject =>
    driveEntry({
      subject,
      resource: resources.get(subject),
      catalogName: catalogNames[subject],
      privateDrive,
      drive,
      hosting: hosting.state(subject),
    }),
  );
  const { openMenu, menu } = useDriveMenu(subject =>
    entries.find(e => e.subject === subject),
  );

  return (
    <ContainerCard data-testid='my-drives'>
      <List role='radiogroup' aria-label='Drives'>
        {entries.map(entry => (
          <DriveRow
            key={entry.subject}
            entry={entry}
            onClick={onDriveSelect}
            onMenu={openMenu}
          />
        ))}
      </List>
      {menu}
    </ContainerCard>
  );
}

const ContainerCard = styled(Card)`
  container-type: inline-size;
  padding: 0;
  overflow: hidden;
`;

/**
 * Rows divide themselves, so the line runs the full width of the card. Nothing
 * here sets inline padding: each row pays its own, which is what lets a row's
 * hover state reach both edges.
 */
const List = styled.div`
  display: flex;
  flex-direction: column;

  > * + * {
    border-top: solid 1px ${p => p.theme.colors.bg2};
  }
`;
