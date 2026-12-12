import { server } from '@tomic/react';
import { useRef, useState, type JSX } from 'react';
import { Button } from '@components/Button';
import { OpenAddressForm } from '@components/forms/OpenAddressForm';
import { Column, Row } from '@components/Row';
import { DrivesCard } from '@components/Drives/DrivesCard';
import { NewInstanceButton } from '@components/NewInstanceButton';
import { useDriveLists } from '@hooks/useAllDrives';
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
  const {
    privateDrive,
    myDrives,
    recentDrives,
    favorite,
    removeFromHistory,
    catalogName,
  } = useDriveLists();

  const openButton = useRef<HTMLButtonElement>(null);
  const [showDriveUrl, setShowDriveUrl] = useState(false);

  function handleSetDrive(url: string) {
    setDrive(url);
    navigate(constructOpenURL(url));
  }

  return (
    <>
      <SettingsSection
        label='My drives'
        initialState
        childSearchKeywords='private drive star saved open url did'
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
          <DrivesCard
            drives={myDrives}
            getLabel={catalogName}
            favorite={favorite}
            testId='my-drives'
            privateDrive={privateDrive}
            onDriveSelect={handleSetDrive}
          />
        </Column>
      </SettingsSection>
      {recentDrives.length > 0 && (
        <SettingsSection
          label='Recently visited'
          initialState
          childSearchKeywords='history recent star only stored on this device'
        >
          <DrivesCard
            drives={recentDrives}
            favorite={favorite}
            onDriveSelect={handleSetDrive}
            onDriveRemove={removeFromHistory}
          />
        </SettingsSection>
      )}
    </>
  );
}
