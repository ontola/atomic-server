import { sameDrive } from '../../helpers/driveSubjects';
import { isDriveNotOnThisDevice } from '../../helpers/isDriveNotOnThisDevice';
import {
  dataBrowser,
  isUnauthorized,
  type Resource,
  useCanWrite,
  useResource,
  useStore,
  useString,
  useSubject,
} from '@tomic/react';
import { Fragment, useEffect, useMemo, useState, type JSX } from 'react';
import { styled } from 'styled-components';
import { useSettings } from '../../helpers/AppSettings';
import { constructOpenURL } from '../../helpers/navigation';
import { Button } from '@tomic/ui/components/Button';
import { ResourceSideBar } from './ResourceSideBar/ResourceSideBar';
import { SidebarSelectionProvider } from './ResourceSideBar/SidebarSelection';
import { SideBarHeader } from './SideBarHeader';
import { SyncStatusLink } from './SyncStatusLink';
import { IconSlot } from './SideBarMenuItem';
import { SimpleErrorBlock } from '../ErrorLook';
import { DriveLoading, useDriveActivity } from '../Drives/DriveLoading';
import { useDesktopDriveRoute } from '../../hooks/useDesktopDriveRoute';
import { useDrivePresentation } from '../Drives/useDrivePresentation';
import { DriveSwitcher } from './DriveSwitcher';
import { Row } from '@tomic/ui/components/Row';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { buildDefaultTrigger } from '@tomic/resource-ui/components/Dropdown/DefaultTrigger';
import { useNavigateWithTransition } from '../../hooks/useNavigateWithTransition';
import { LuChevronsUpDown } from 'react-icons/lu';
import { useCurrentSubject } from '../../helpers/useCurrentSubject';
import { ScrollArea } from '@tomic/ui/components/ScrollArea';
import { DropEdge } from './ResourceSideBar/DropEdge';
import { SideBarMoreRow } from './SideBarMoreRow';
import { useSidebarChildren } from './useSidebarChildren';
import { LoaderInline } from '@tomic/ui/components/Loader';
import { QuickCreateRow } from '../NewInstanceButton';
import { ResourceGlyph } from '../ResourceGlyph';
import { UiHint } from '../UiHint';
import { useIsPrivateDrive } from '../../hooks/useIsPrivateDrive';
import { useStaysTrue } from '../../hooks/useStaysTrue';
import { useSharedPartName } from '../../hooks/useSharedPartName';
import { useHiddenDriveSubjects } from '../../hooks/useVisibleDriveChildren';
import { paths } from '../../routes/paths';
import { useVaultBackedUp } from '../../helpers/managed/useVaultBackedUp';
import { useNewWithoutBackup } from '../../hooks/useNewWithoutBackup';

interface SideBarDriveProps {
  onItemClick: () => unknown;
}

/**
 * Shows the current Drive, it's children and an option to change to a different Drive.
 * Must render inside the sidebar's `DndContext` (see `SideBar`).
 */
export function SideBarDrive({ onItemClick }: SideBarDriveProps): JSX.Element {
  const store = useStore();
  const { drive, agent } = useSettings();
  const hidden = useHiddenDriveSubjects(drive);
  const checking = useDesktopDriveRoute(drive) === 'checking';
  const {
    resource: driveResource,
    error,
    pending,
    label,
  } = useDrivePresentation(drive);
  const unauthorized = isUnauthorized(error);
  const missing =
    !unauthorized && isDriveNotOnThisDevice(drive, error, store, drive);
  const sharedName = useSharedPartName()(drive);
  const {
    subjects: subResources,
    loading: childrenLoading,
    showMore,
  } = useSidebarChildren(drive, { hidden });
  const agentCanWrite = useCanWrite(driveResource);
  const [currentSubject] = useCurrentSubject();
  const currentResource = useResource(currentSubject);
  const [ancestry, setAncestry] = useState<string[]>([]);
  // One array for the whole render: a fresh `[drive]` per render defeats the
  // memo on every top-level row, and with it the rows below.
  const driveHierarchy = useMemo(() => [drive], [drive]);
  const navigate = useNavigateWithTransition();
  // Read through the status so the label follows sync turning on or off.
  const {
    status: syncStatus,
    syncing,
    blocked,
    unreachable,
    fetching,
    filling,
  } = useDriveActivity(drive);
  // More items are on their way. Not for a sync that is over in a moment.
  const showFilling = useStaysTrue(filling, 1_000);
  const unhosted =
    !!syncStatus.drive && store.isUnhostedDrive(syncStatus.drive);
  // A saved pairing alone does not confirm a second copy.
  const backedUp = useVaultBackedUp(syncStatus.drive, unhosted);
  const isNew = useNewWithoutBackup(driveResource);

  useEffect(() => {
    store.getResourceAncestry(currentResource.stable).then(result => {
      setAncestry(result);
    });
  }, [store, currentResource.stable]);

  return (
    <>
      <SideBarHeader>
        <DriveTitleLink
          onItemClick={onItemClick}
          driveResource={driveResource}
          driveName={
            error && sharedName
              ? sharedName
              : unauthorized
                ? 'Unauthorized'
                : label
          }
        />
        <UiHint target='drive-switcher'>
          <div style={{ display: 'flex', alignItems: 'stretch' }}>
            <DriveSwitcher
              Trigger={DriveSwitcherTrigger}
              onSwitch={onItemClick}
            />
          </div>
        </UiHint>
      </SideBarHeader>
      {unhosted && backedUp === false && !isNew && (
        <UnhostedNote
          clean
          data-testid='sidebar-unhosted'
          title='No confirmed Cloud Vault backup for this drive. Open the sync settings.'
          onClick={() => {
            onItemClick();
            navigate(`${paths.sync}&drive=${encodeURIComponent(drive)}`);
          }}
        >
          <span>No confirmed backup</span>
          <u>Sync</u>
        </UnhostedNote>
      )}
      <SidebarSelectionProvider current={currentSubject} ancestry={ancestry}>
        <StyledScrollArea>
          <ListWrapper>
            <DropEdge
              parentHierarchy={driveHierarchy}
              index={0}
              prevSubject={undefined}
              nextSubject={subResources[0]}
            />
            {/* Gate on `subResources` (reactive `useChildren` state), NOT on
                `driveResource.isReady()`. The latter is a proxy read the React
                Compiler memoizes on the stable ref, so when the drive flips to
                ready it doesn't re-render and the sidebar stays empty even
                though the children are in state (confirmed: `setSubjects([3])`
                ran but the list rendered nothing). If we HAVE children, show
                them; otherwise a loader / error, below the New row. */}
            {subResources.map((child, index) => {
              return (
                <Fragment key={child}>
                  <ResourceSideBar
                    subject={child}
                    renderedHierarchy={driveHierarchy}
                    onClick={onItemClick}
                  />
                  <DropEdge
                    parentHierarchy={driveHierarchy}
                    index={index + 1}
                    prevSubject={child}
                    nextSubject={subResources[index + 1]}
                  />
                </Fragment>
              );
            })}
            {showMore && <SideBarMoreRow onClick={showMore} />}
            {/* "New" comes before the loading and sync lines, which come and
                go on their own. Below them it jumped up by a line when the
                first sync of a new drive ended, often between someone's press
                and release, and that click was lost. */}
            {agentCanWrite && !error && !pending && (
              <NewResourceRow gap='0' center>
                <QuickCreateRow
                  parent={drive}
                  sidebar
                  onItemClick={onItemClick}
                />
              </NewResourceRow>
            )}
            {subResources.length > 0 ? null : checking ||
              pending ||
              (blocked && !unauthorized) ||
              (syncing && (!error || missing)) ? (
              <DriveLoading
                place='sidebar'
                syncing={syncing}
                onNavigate={onItemClick}
              />
            ) : missing ? (
              <DriveNotice role='status'>
                This drive could not be loaded.
              </DriveNotice>
            ) : error && !sharedName ? (
              <SideBarErr>
                {unauthorized
                  ? agent
                    ? 'unauthorized'
                    : 'This drive is private, sign in to view it'
                  : error.message}
              </SideBarErr>
            ) : fetching ? (
              <DriveLoading
                place='sidebar'
                syncing={syncing}
                unreachable={unreachable && !childrenLoading}
                onNavigate={onItemClick}
              />
            ) : childrenLoading ? (
              <SideBarLoader />
            ) : null}
            {subResources.length > 0 && showFilling && (
              <SyncStatusLink place='sidebar' onNavigate={onItemClick} />
            )}
          </ListWrapper>
        </StyledScrollArea>
      </SidebarSelectionProvider>
    </>
  );
}

const UnhostedNote = styled(Button)`
  display: flex;
  justify-content: space-between;
  gap: 0.5rem;
  margin-inline: ${p => p.theme.margin}rem;
  padding: 0.2rem 0.5rem;
  font-size: 0.75rem;
  color: ${p => p.theme.colors.textLight};
  text-align: left;
`;

const DriveGlyph = styled(IconSlot)`
  color: ${p => p.theme.colors.textLight};
`;

const DriveTitle = styled.h2`
  margin: 0;
  padding: 0;
  font-size: 1.05rem;
  font-weight: 600;
  line-height: 1.2;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`;

/**
 * The title and the drive-switcher chevron form one segmented control: the
 * left part opens the drive, the right part opens the switcher menu. Flush
 * inner edges, shared outer rounding, each half highlights on its own.
 */
const TitleButton = styled(Button)<{ current?: boolean }>`
  display: flex;
  align-items: center;
  gap: 0.4rem;
  text-align: left;
  /* Fill the header so the chevron is always pinned to the right; the name
     truncates when longer than the sidebar. */
  flex: 1;
  min-width: 0;
  /* Icon and name in the same columns as the rows below. */
  padding: 0.35rem 0.2rem;
  border: none;
  border-radius: ${p => p.theme.radius} 0 0 ${p => p.theme.radius};

  ${({ current, theme }) => current && `color: ${theme.colors.main};`}

  @media (hover: hover) {
    &:hover {
      background-color: ${props => props.theme.colors.bg1};
    }
  }
  &:active {
    background-color: ${props => props.theme.colors.bg2};
  }
`;

const SwitcherButton = styled(IconButton).attrs<{
  'data-sidebar-drive-switcher'?: string;
}>({ 'data-sidebar-drive-switcher': '' })`
  align-self: stretch;
  height: auto;
  width: auto;
  padding-inline: 0.35rem;
  border: none;
  border-radius: 0 ${p => p.theme.radius} ${p => p.theme.radius} 0;
  color: ${p => p.theme.colors.textLight};
  font-size: 0.85rem;

  &:focus-visible {
    background-color: ${p => p.theme.colors.bg1};
    color: ${p => p.theme.colors.text};
  }
  /* Touch keeps :hover after a tap; only apply it with a real hover. */
  @media (hover: hover) {
    &:hover {
      background-color: ${p => p.theme.colors.bg1};
      color: ${p => p.theme.colors.text};
    }
  }
  &:active {
    background-color: ${p => p.theme.colors.bg2};
  }
`;

const DriveSwitcherTrigger = buildDefaultTrigger(
  <LuChevronsUpDown />,
  () => 'Switch Drive',
  SwitcherButton,
);

/** Left half of the header: glyph and name, goes to the drive's page. */
function DriveTitleLink({
  onItemClick,
  driveResource,
  driveName,
}: {
  onItemClick: () => unknown;
  driveResource: Resource;
  driveName: string;
}): JSX.Element {
  const { drive, showSidebarIcons } = useSettings();
  const isPrivateDrive = useIsPrivateDrive(drive);
  const [currentSubject] = useCurrentSubject();
  const navigate = useNavigateWithTransition();
  // A drive with its own emoji or icon shows that; the private drive is
  // "home" by default, any other drive falls back to the class icon.
  const [driveEmoji] = useString(driveResource, dataBrowser.properties.emoji);
  const [driveIcon] = useSubject(driveResource, dataBrowser.properties.icon);
  const hasCustomGlyph = !!(driveEmoji || driveIcon);

  return (
    <TitleButton
      clean
      current={sameDrive(drive, currentSubject)}
      title={`Open ${driveName}`}
      aria-label={`Open ${driveName}`}
      data-testid='sidebar-drive-open'
      onClick={() => {
        onItemClick();
        navigate(constructOpenURL(drive));
      }}
    >
      {showSidebarIcons && (
        <DriveGlyph aria-hidden>
          {!hasCustomGlyph && isPrivateDrive ? (
            '🏠'
          ) : (
            <ResourceGlyph resource={driveResource} />
          )}
        </DriveGlyph>
      )}
      <DriveTitle data-testid='current-drive-title'>{driveName}</DriveTitle>
    </TitleButton>
  );
}

const SideBarErr = styled(SimpleErrorBlock)`
  margin-inline-end: ${props => props.theme.size()};
  overflow-wrap: anywhere;
`;

const DriveNotice = styled.p`
  color: ${p => p.theme.colors.textLight};
  font-size: 0.875rem;
  margin: 0.55rem 0.75rem;
`;

const ListWrapper = styled.div`
  overflow-x: hidden;
  position: relative;
  padding-inline: ${p => p.theme.margin}rem;
  padding-bottom: 1rem;
`;

const StyledScrollArea = styled(ScrollArea)`
  /* Reserve around four rows for the tree, even with every panel expanded. */
  flex: 1 0 0;
  min-height: min(8rem, 35%);
  overflow: hidden;
`;

const SideBarLoader = styled(LoaderInline)`
  display: block;
  height: 1.5rem;
  margin-block: 0.3rem;
`;

const NewResourceRow = styled(Row)`
  overflow: visible;
`;
