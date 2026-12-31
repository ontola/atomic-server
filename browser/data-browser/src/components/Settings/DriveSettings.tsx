import { server } from '@tomic/react';
import { useRef, useState, type JSX, type KeyboardEvent } from 'react';
import { FaHardDrive } from 'react-icons/fa6';
import { styled } from 'styled-components';
import { Details } from '@tomic/ui/components/Details';
import { Button } from '@components/Button';
import { Card } from '@components/Card';
import { DriveRow, useDriveEntries } from '@components/Drives/DriveRow';
import { DriveLoading } from '@components/Drives/DriveLoading';
import { useDriveMenu } from '@components/Drives/DriveMenu';
import { OpenAddressForm } from '@components/forms/OpenAddressForm';
import { Column, Row } from '@components/Row';
import { NewInstanceButton } from '@components/NewInstanceButton';
import { constructOpenURL } from '@helpers/navigation';
import { driveDisplayName } from '@helpers/driveDisplayName';
import type { CatalogEntry } from '@helpers/managed/driveCatalog';
import { useSettings } from '@helpers/AppSettings';
import { useNavigateWithTransition } from '@hooks/useNavigateWithTransition';
import { SettingsSection } from './SettingsSection';
import { settingsKeywords } from './settingsKeywords';

/** The drives you have. A drive's own configuration is not yours, so it
 *  lives with the drive (the gear on its page), not here. */
export function DriveSettings(): JSX.Element {
  return (
    <SettingsSection
      label='Drives'
      id='drive'
      childSearchKeywords={settingsKeywords.drive}
    >
      <Column gap='0.75rem'>
        <DriveLists />
      </Column>
    </SettingsSection>
  );
}

function DriveLists(): JSX.Element {
  const { drive, setDrive } = useSettings();
  const navigate = useNavigateWithTransition();
  const openButton = useRef<HTMLButtonElement>(null);
  const [showDriveUrl, setShowDriveUrl] = useState(false);
  // Every drive, in the drive picker's order and with its labels: the picker
  // shows the first ten of this same list.
  const { entries, favorite, loading, syncing, removedDrives, putBack } =
    useDriveEntries();
  const { openMenu, menu } = useDriveMenu();

  function handleSetDrive(url: string) {
    setDrive(url);
    navigate(constructOpenURL(url));
  }

  return (
    <SettingsSection
      label='My drives'
      initialState
      childSearchKeywords='personal private drive star saved open url did recent remove removed put back delete'
    >
      <Column gap='0.75rem'>
        {/* The URL field stays hidden until asked for: it is the rarer of
              the two actions by a wide margin. */}
        <Row gap='0.5rem'>
          <NewInstanceButton
            klass={server.classes.drive}
            subtle
            icon
            label='New'
          />
          <Button
            subtle
            ref={openButton}
            aria-label={showDriveUrl ? 'Cancel' : 'Open a drive by URL'}
            title={showDriveUrl ? undefined : 'Open a drive by URL or DID'}
            onClick={() => setShowDriveUrl(open => !open)}
            aria-expanded={showDriveUrl}
            data-test='open-drive-by-url'
          >
            {showDriveUrl ? 'Cancel' : 'Open'}
          </Button>
        </Row>
        {showDriveUrl && (
          <OpenAddressForm
            kind='drive'
            current={drive}
            onOpen={handleSetDrive}
            onDismiss={() => {
              setShowDriveUrl(false);
              openButton.current?.focus();
            }}
          />
        )}
        <ContainerCard data-testid='my-drives'>
          {(loading || syncing) && (
            <DriveLoading list place='page' syncing={syncing} />
          )}
          <List
            role='radiogroup'
            aria-label='Drives'
            aria-busy={loading || syncing}
            onKeyDown={focusDrive}
          >
            {entries.map(entry => (
              <DriveRow
                key={entry.subject}
                entry={entry}
                star={favorite(entry.subject)}
                onClick={handleSetDrive}
                onMenu={openMenu}
              />
            ))}
          </List>
          {menu}
        </ContainerCard>
        {removedDrives.length > 0 && (
          <Details title='Removed from your list' noIndent subtle>
            <ContainerCard data-testid='removed-drives'>
              <List>
                {removedDrives.map(entry => (
                  <RemovedDrive
                    key={entry.drive_subject}
                    entry={entry}
                    onPutBack={putBack}
                  />
                ))}
              </List>
            </ContainerCard>
          </Details>
        )}
      </Column>
    </SettingsSection>
  );
}

function RemovedDrive({
  entry: { drive_subject, drive_name, drive_emoji },
  onPutBack,
}: {
  entry: CatalogEntry;
  onPutBack: (subject: string) => void;
}): JSX.Element {
  const name = driveDisplayName(drive_name, drive_subject);

  return (
    <RemovedRow center gap='0.6rem'>
      <Glyph>{drive_emoji || <FaHardDrive />}</Glyph>
      <Name title={drive_subject}>{name}</Name>
      <Button
        subtle
        aria-label={`Put back ${name}`}
        onClick={() => onPutBack(drive_subject)}
      >
        Put back
      </Button>
    </RemovedRow>
  );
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

/** Rows lay themselves out rather than using CardRow, which pads for blocks of
 *  content, and divide themselves so the line runs the card's full width. */
const ContainerCard = styled(Card)`
  container-type: inline-size;
  padding: 0;
  overflow: hidden;
`;

const RemovedRow = styled(Row)`
  padding: 0.4rem 0.75rem;
`;

const Glyph = styled.span`
  display: inline-flex;
  justify-content: center;
  width: 1.25em;
`;

const Name = styled.span`
  flex: 1;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
`;

const List = styled.div`
  display: flex;
  flex-direction: column;

  > * + * {
    border-top: solid 1px ${p => p.theme.colors.bg2};
  }
`;
