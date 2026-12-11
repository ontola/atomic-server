import {
  Datatype,
  core,
  useCanWrite,
  useStore,
  type Resource,
  type Server,
} from '@tomic/react';
import { ContainerNarrow } from '@tomic/ui/components/Containers';
import { Button } from '@tomic/ui/components/Button';
import { newlyOpenedDrives } from '@helpers/newlyOpenedDrives';
import { useSettings } from '@helpers/AppSettings';
import { ResourcePageProps } from '../ResourcePage';
import { EditableTitle } from '@tomic/resource-ui/components/EditableTitle';
import { useVisibleDriveChildren } from '@hooks/useVisibleDriveChildren';
import { useIsPrivateDrive } from '@hooks/useIsPrivateDrive';
import { PrivateDriveBadge } from '@components/Drives/PrivateDriveBadge';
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
import { useEffect, useRef, useState, type JSX } from 'react';
import { useVectorIndexStatus } from '@hooks/useVectorIndexStatus';
import { useSavedDriveToggle } from '@hooks/useSavedDriveToggle';
import { useDriveHistory } from '@hooks/useDriveHistory';
import { usePrivateDrive } from '@hooks/usePrivateDrive';
import { VectorIndexingIndicator } from '@components/VectorIndexingIndicator';
import { ValueFormAddButton } from '@components/forms/ValueForm/ValueFormAddButton';
import { FileDropZone } from '@components/forms/FileDropzone/FileDropzone';
import { GettingStartedPanel } from '@components/SideBar/GettingStartedPanel';
import { DriveSettingsDialog } from './DriveSettingsDialog';
import { EmptyDriveStart } from './EmptyDriveStart';
import {
  ActivityFeed,
  DrivePeople,
  QuickCreateCards,
  ResourceList,
  SectionTitle,
} from './DriveHome';

/** A View for Drives, which function similar to a homepage or dashboard. */
function DrivePage({ resource }: ResourcePageProps<Server.Drive>): JSX.Element {
  const { drive: baseURL, setDrive: setBaseURL } = useSettings();
  const { subjects: subResources, loading } = useVisibleDriveChildren(
    resource.subject,
  );
  const [dialogProps, showSettings, , settingsOpen] = useDialog();
  const [iconPickerOpen, setIconPickerOpen] = useState<boolean>();

  const vectorIndexing = useVectorIndexStatus();

  const canEdit = useCanWrite(resource);
  const empty = useSettledEmpty(resource, loading, subResources.length === 0);
  // A starter being added: the drive has its first resource, not all of them.
  const [filling, setFilling] = useState(false);
  const showStart =
    canEdit && (filling || (empty && subResources.length === 0));
  const isPrivateDrive = useIsPrivateDrive(resource.subject);
  const { privateDrive } = usePrivateDrive();
  const [isSaved] = useSavedDriveToggle(resource.subject);
  const [, addToHistory] = useDriveHistory();
  const canSave = !!privateDrive && !isPrivateDrive;

  // A drive opened by link shows up under Recently visited, where it can be
  // starred later, unless it is already one of My drives.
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
    if (!baseURL) {
      setBaseURL(resource.subject);
    }
  }, [baseURL, setBaseURL, resource.subject]);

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
                      ? 'Your private drive keeps its name. It is tied to your account, not to a project.'
                      : undefined
                  }
                />
                {isPrivateDrive && <PrivateDriveBadge />}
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
                {baseURL !== resource.subject && (
                  <Button subtle onClick={() => setBaseURL(resource.subject)}>
                    Set as current drive
                  </Button>
                )}
              </Actions>
            </Header>

            {showStart && (
              <EmptyDriveStart drive={resource.subject} onActive={setFilling} />
            )}

            <ValueFormAddButton
              resource={resource}
              propertyURL={core.properties.description}
              datatype={Datatype.MARKDOWN}
              buttonLabel='Add description'
            />

            <GettingStartedPanel
              key={`getting-started-page:${resource.subject}`}
              placement='page'
            />

            <ActivityFeed
              key={resource.subject}
              subjects={subResources}
              drive={resource.subject}
            />

            {!showStart && (subResources.length > 0 || !canEdit) && (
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

/**
 * Newly created, local-only and synced drives can show the local result as
 * soon as useChildren finishes. Other drives may have a partial offline index.
 */
function useSettledEmpty(
  resource: Resource,
  loading: boolean,
  noChildren: boolean,
): boolean {
  const drive = resource.subject;
  const raw = resource.__internalObject;
  const empty = !loading && noChildren;
  const store = useStore();
  const complete =
    empty &&
    (store.isUnhostedDrive(drive) || store.hasCompletedDriveSyncFor(drive));
  const [settledDrive, setSettledDrive] = useState<string>();
  const firstRead = useRef<Resource | null>(null);

  useEffect(() => {
    if (newlyOpenedDrives.delete(raw)) firstRead.current = raw;

    const firstVisit = firstRead.current !== null && firstRead.current === raw;
    if (!loading || !firstVisit) firstRead.current = null;

    if (!empty || complete) {
      setSettledDrive(undefined);

      return;
    }

    if (settledDrive === drive) return;

    if (firstVisit) {
      setSettledDrive(drive);

      return;
    }

    const settle = () => setSettledDrive(drive);
    const off = store.onceDriveSynced(drive, settle);
    const timer = setTimeout(settle, 400);

    return () => {
      off();
      clearTimeout(timer);
    };
  }, [store, drive, raw, loading, empty, complete, settledDrive]);

  return empty && (complete || settledDrive === drive);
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
