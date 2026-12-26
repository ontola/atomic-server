import { Datatype, core, useCanWrite, type Server } from '@tomic/react';
import { ContainerNarrow } from '@tomic/ui/components/Containers';
import { Button } from '@tomic/ui/components/Button';
import { sameDrive } from '@helpers/driveSubjects';
import { useSettings } from '@helpers/AppSettings';
import { ResourcePageProps } from '../ResourcePage';
import { EditableTitle } from '@tomic/resource-ui/components/EditableTitle';
import { useVisibleDriveChildren } from '@hooks/useVisibleDriveChildren';
import { useIsPrivateDrive } from '@hooks/useIsPrivateDrive';
import {
  DriveLoading,
  useDriveActivity,
} from '@components/Drives/DriveLoading';
import { PrivateDriveBadge } from '@components/Drives/PrivateDriveBadge';
import { HostingTag } from '@components/Drives/HostingTag';
import { useDriveHostingStates } from '@hooks/useDriveHostingStates';
import {
  IconPickerDialog,
  ResourceCoverImage,
  TitleDecorationAffordances,
} from '@tomic/resource-ui/components/ResourceDecorations';
import { Column } from '@tomic/ui/components/Row';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { styled } from 'styled-components';
import { useDialog } from '@tomic/ui/components/Dialog/useDialog';
import { FaGear } from 'react-icons/fa6';
import { useStaysTrue } from '@hooks/useStaysTrue';
import { lazy, Suspense, useEffect, useState, type JSX } from 'react';
import { useVectorIndexStatus } from '@hooks/useVectorIndexStatus';
import { useSavedDrives } from '@hooks/useSavedDrives';
import { useDriveHistory } from '@hooks/useDriveHistory';
import { usePrivateDrive } from '@hooks/usePrivateDrive';
import { VectorIndexingIndicator } from '@components/VectorIndexingIndicator';
import { ValueFormAddButton } from '@components/forms/ValueForm/ValueFormAddButton';
import { FileDropZone } from '@components/forms/FileDropzone/FileDropzone';
import { DriveSettingsDialog } from './DriveSettingsDialog';
import {
  ActivityFeed,
  DrivePeople,
  QuickCreateCards,
  ResourceList,
  SectionTitle,
} from './DriveHome';

// Brings the starters and the source of their apps with it.
const EmptyDriveStart = lazy(() => import('./EmptyDriveStart'));

/** A View for Drives, which function similar to a homepage or dashboard. */
function DrivePage({ resource }: ResourcePageProps<Server.Drive>): JSX.Element {
  const { drive, setDrive, sideBarLocked } = useSettings();
  const { subjects: subResources, loading } = useVisibleDriveChildren(
    resource.subject,
  );
  const [dialogProps, showSettings, , settingsOpen] = useDialog();
  const [iconPickerOpen, setIconPickerOpen] = useState<boolean>();

  const vectorIndexing = useVectorIndexStatus();

  const canEdit = useCanWrite(resource);
  const { syncing, unreachable, fetching, arriving, blocked, failed } =
    useDriveActivity(resource.subject);
  const waiting = (loading || fetching) && subResources.length === 0;
  // The child list is built in steps, so it reads empty for a beat while a full
  // drive is still loading; the empty-drive start must not flash up then.
  const empty = useStaysTrue(!waiting && subResources.length === 0, 400);
  // A starter being added: the drive has its first resource, not all of them.
  const [filling, setFilling] = useState(false);
  const showStart = canEdit && (filling || empty);
  const isPrivateDrive = useIsPrivateDrive(resource.subject);
  const { privateDrive } = usePrivateDrive();
  const [savedDrives] = useSavedDrives();
  const isSaved = savedDrives.some(subject =>
    sameDrive(subject, resource.subject),
  );
  const [, addToHistory] = useDriveHistory();
  const canSave = !!privateDrive && !isPrivateDrive;
  const hosting = useDriveHostingStates().state(resource.subject);

  // A drive opened by link joins the history, so it shows in the drive list
  // and can be starred later, unless it is already one of My drives.
  useEffect(() => {
    if (canSave && !isSaved) {
      addToHistory(resource.subject);
    }
  }, [canSave, isSaved, resource.subject, addToHistory]);

  // Adopt the drive being viewed when none is set. Not during render: setting
  // it updates the settings provider, which React rejects while this component
  // renders. It happens when another tab clears the shared `drive` setting
  // under an open one.
  useEffect(() => {
    if (!drive) {
      setDrive(resource.subject);
    }
  }, [drive, setDrive, resource.subject]);

  return (
    <>
      <ResourceCoverImage resource={resource} />
      <FileDropZone parentResource={resource}>
        <ContainerNarrow>
          <Column gap='2rem'>
            <Header>
              <TitleArea>
                <EditableTitle
                  resource={resource}
                  pointedAt
                  // Its subject is derived from your key: there is exactly one and
                  // it cannot be swapped. A name like "Q3 Launch" on it would be a
                  // name that lies about what the thing is.
                  lockedReason={
                    isPrivateDrive
                      ? 'Your personal drive keeps its name. It is tied to your account, not to a project.'
                      : undefined
                  }
                />
                {isPrivateDrive && <PrivateDriveBadge />}
                <HostingTag hosting={hosting} />
                {vectorIndexing && <VectorIndexingIndicator />}
              </TitleArea>
              <Actions>
                <TitleDecorationAffordances
                  resource={resource}
                  onPickIcon={() => setIconPickerOpen(true)}
                  bare
                />
                <IconButton
                  title='Drive settings'
                  aria-label='Drive settings'
                  size='1.1em'
                  onClick={showSettings}
                  data-testid='drive-settings-button'
                >
                  <FaGear />
                </IconButton>
                <DrivePeople />
                {!sameDrive(resource.subject, drive) && (
                  <Button subtle onClick={() => setDrive(resource.subject)}>
                    Set as current drive
                  </Button>
                )}
              </Actions>
            </Header>

            {/* With the sidebar closed, as on a phone, this is the only place
                that shows other drives coming in, or not coming in. */}
            {((waiting && !filling) ||
              (!sideBarLocked && (arriving || blocked || failed))) && (
              <DriveLoading
                place='page'
                syncing={syncing || arriving || failed}
                unreachable={unreachable && !loading}
              />
            )}

            {showStart && (
              <Suspense fallback={null}>
                <EmptyDriveStart
                  drive={resource.subject}
                  onActive={setFilling}
                />
              </Suspense>
            )}

            <ValueFormAddButton
              resource={resource}
              propertyURL={core.properties.description}
              datatype={Datatype.MARKDOWN}
              buttonLabel='Add description'
            />

            <ActivityFeed
              key={resource.subject}
              subjects={subResources}
              drive={resource.subject}
            />

            {!waiting &&
              !showStart &&
              (subResources.length > 0 || !canEdit) && (
                <section>
                  <SectionTitle>Resources</SectionTitle>
                  {subResources.length > 0 ? (
                    <ResourceList
                      key={resource.subject}
                      subjects={subResources}
                    />
                  ) : (
                    <p>Nothing here yet.</p>
                  )}
                </section>
              )}

            {canEdit && !showStart && subResources.length > 0 && (
              <QuickCreateCards parent={resource.subject} />
            )}
          </Column>
        </ContainerNarrow>
      </FileDropZone>
      {iconPickerOpen !== undefined && (
        <IconPickerDialog
          resource={resource}
          show={iconPickerOpen}
          onShowChange={setIconPickerOpen}
        />
      )}
      <DriveSettingsDialog
        drive={resource}
        dialogProps={dialogProps}
        isOpen={settingsOpen}
      />
    </>
  );
}

export default DrivePage;

const Header = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem 1rem;
`;

/** Takes the room the buttons leave; the title wraps inside it. */
const TitleArea = styled.div`
  flex: 1 1 12rem;
  min-width: 0;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.5rem 1rem;

  h1 {
    margin: 0;
  }
`;

const Actions = styled.div`
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.25rem;
  margin-left: auto;
`;
