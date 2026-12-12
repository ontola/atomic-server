import { server } from '@tomic/react';
import { useId, useState, type JSX } from 'react';
import { styled } from 'styled-components';
import { Button } from '@components/Button';
import { Card } from '@components/Card';
import { DriveRow, useDriveEntries } from '@components/Drives/DriveRow';
import { DriveLoading } from '@components/Drives/DriveLoading';
import { useDriveMenu } from '@components/Drives/DriveMenu';
import { ErrorLook } from '@components/ErrorLook';
import { Column, Row } from '@components/Row';
import { NewInstanceButton } from '@components/NewInstanceButton';
import {
  InputStyled,
  InputWrapper,
  LabelStyled,
} from '@components/forms/InputStyles';
import { useDriveHistory } from '@hooks/useDriveHistory';
import { constructOpenURL } from '@helpers/navigation';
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
  const [, addToHistory] = useDriveHistory();

  const driveUrlId = useId();
  const [driveInput, setDriveInput] = useState('');
  const [driveErr, setDriveErr] = useState<Error | undefined>();
  const [showDriveUrl, setShowDriveUrl] = useState(false);
  // Every drive, in the drive picker's order and with its labels: the picker
  // shows the first ten of this same list.
  const { entries, loading, syncing } = useDriveEntries();
  const { openMenu, menu } = useDriveMenu();

  function handleSetDrive(url: string) {
    setDrive(url);
    addToHistory(url);
    navigate(constructOpenURL(url));
  }

  function handleOpenDriveInput() {
    try {
      handleSetDrive(driveInput);
    } catch (e) {
      setDriveErr(e as Error);
    }
  }

  return (
    <SettingsSection
      label='My drives'
      initialState
      childSearchKeywords='private drive star saved open url did recent remove delete'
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
            aria-label='Open a drive by URL'
            title='Open a drive by URL or DID'
            onClick={() => setShowDriveUrl(open => !open)}
            aria-expanded={showDriveUrl}
            data-test='open-drive-by-url'
          >
            Open
          </Button>
        </Row>
        {showDriveUrl && (
          <div>
            <LabelStyled htmlFor={driveUrlId}>
              Open a drive by URL or DID
            </LabelStyled>
            <Row>
              <InputWrapper>
                <InputStyled
                  id={driveUrlId}
                  data-testid='drive-url-input'
                  value={driveInput}
                  onChange={e => setDriveInput(e.target.value)}
                  placeholder='Enter a Drive DID or URL'
                  autoFocus
                />
              </InputWrapper>
              <Button
                onClick={handleOpenDriveInput}
                disabled={!driveInput || drive === driveInput}
                data-test='drive-url-save'
              >
                Open
              </Button>
            </Row>
            {driveErr && <ErrorLook>{driveErr.message}</ErrorLook>}
          </div>
        )}
        <ContainerCard data-testid='my-drives'>
          {(loading || syncing) && <DriveLoading list syncing={syncing} />}
          <List
            role='radiogroup'
            aria-label='Drives'
            aria-busy={loading || syncing}
          >
            {entries.map(entry => (
              <DriveRow
                key={entry.subject}
                entry={entry}
                onClick={handleSetDrive}
                onMenu={openMenu}
              />
            ))}
          </List>
          {menu}
        </ContainerCard>
      </Column>
    </SettingsSection>
  );
}

/** Rows lay themselves out rather than using CardRow, which pads for blocks of
 *  content, and divide themselves so the line runs the card's full width. */
const ContainerCard = styled(Card)`
  container-type: inline-size;
  padding: 0;
  overflow: hidden;
`;

const List = styled.div`
  display: flex;
  flex-direction: column;

  > * + * {
    border-top: solid 1px ${p => p.theme.colors.bg2};
  }
`;
