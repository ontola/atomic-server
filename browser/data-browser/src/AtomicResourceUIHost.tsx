import { KanbanTaskTimerControl } from './components/MyTasks/TaskTimerControl';
import { TaskTitle } from './components/MyTasks/TaskTitle';
import { RowComments } from './components/CommentsPanel/CommentsPanelContainer';
import { openTaskGuide } from './helpers/tasks/onboardingGuide';
import { lazy, Suspense, useMemo, type PropsWithChildren } from 'react';
import { useNavigate, useRouter, useSearch } from '@tanstack/react-router';
import { dataBrowser, useResource, useStore } from '@tomic/react';
import {
  ResourceUIHostProvider,
  type ResourceUIHost,
  type DriveApps as DriveAppsData,
} from '@tomic/resource-ui/ResourceUIHost';
import { findOwningDrive } from '@tomic/resource-ui/helpers/owningDrive';
import { useOwningOrOpenDrive } from '@tomic/resource-ui/hooks/useOwningDrive';
import type { AppFrameHostProps } from '@tomic/resource-ui/collectionView';
import { useSettings } from './helpers/AppSettings';
import { useAllDrives } from './hooks/useAllDrives';
import { useRepairHome } from './hooks/useRepairHome';
import { useStableSubjects } from './hooks/useStableSubjects';
import {
  DEFAULT_VIEW_CATALOG_URL,
  useViewCatalogUrl,
} from './helpers/viewCatalogUrl';
import { useNavigateWithTransition } from './hooks/useNavigateWithTransition';
import { constructOpenURL, pathToURL } from './helpers/navigation';
import { isRunningInTauri } from './helpers/tauri';
import { errorHandler } from './handlers/errorHandler';
import { holdBootSplash } from './helpers/bootSplash';
import { isEmbedded } from './helpers/embedMode';
import { loadAtomicWasm } from './helpers/managed/recovery';
import { useDriveApps } from './chunks/AppPage/useDriveApps';
import { grantAppTable, revokeAppTable } from './chunks/AppPage/appTableAccess';
const LazyAppFrame = lazy(() =>
  import('./chunks/AppPage/AppFrame').then(m => ({ default: m.AppFrame })),
);
const ResourceCard = lazy(() => import('./views/Card/ResourceCard'));
const TaskFields = lazy(() => import('./components/MyTasks/TaskFields'));
const TaskListView = lazy(() => import('./components/MyTasks/TableTaskList'));
const TableRTE = lazy(() =>
  import('./chunks/RTE/TableRTE').then(m => ({ default: m.TableRTE })),
);
import CrashPage from './views/CrashPage';
import { useRootWelcomeLayout } from './context/RootWelcomeLayoutContext';
const WorkspaceControls = lazy(() =>
  import('./chunks/PluginRuns/WorkspaceControls').then(m => ({
    default: m.WorkspaceControls,
  })),
);
const FeedbackButton = lazy(() =>
  import('./components/SideBar/FeedbackButton').then(m => ({
    default: m.FeedbackButton,
  })),
);
const links = { constructOpenURL, pathToURL };
const loading = {
  hold: holdBootSplash,
  delay: (centered: boolean) => (centered && isEmbedded() ? 1000 : 0),
};

function AppFrame(props: AppFrameHostProps) {
  return (
    <Suspense fallback={null}>
      <LazyAppFrame {...props} />
    </Suspense>
  );
}

function DriveApps({
  table,
  children,
}: {
  table: string;
  children: (apps: DriveAppsData) => React.ReactNode;
}) {
  const store = useStore();
  const drive = useOwningOrOpenDrive(table);
  const apps = useDriveApps(drive);
  const withGrants = useMemo(
    (): DriveAppsData =>
      drive
        ? {
            ...apps,
            grantTable: (app, target) =>
              grantAppTable(store, { drive, app, table: target }),
            // An app of another drive may have been added as a tab before.
            revokeTable: async (app, target) =>
              revokeAppTable(store, {
                drive: (await findOwningDrive(store, app)) ?? drive,
                app,
                table: target,
              }),
          }
        : apps,
    [apps, store, drive],
  );

  return children(withGrants);
}

function EmbeddedResource(props: { subject: string; highlight?: boolean }) {
  const resource = useResource(props.subject);

  return (
    <Suspense fallback={null}>
      {resource.hasClasses(dataBrowser.classes.table) ? (
        <TableRTE subject={props.subject} />
      ) : (
        <ResourceCard {...props} />
      )}
    </Suspense>
  );
}

function ErrorFallback({
  error,
  clearError,
}: {
  error: Error;
  clearError: () => void;
}) {
  return (
    <CrashPage
      error={error}
      clearError={clearError}
      info={{} as React.ErrorInfo}
    />
  );
}

/** The Atomic shell supplies navigation and integrations; the packages own the complete page and record UI. */
export function AtomicResourceUIHost({ children }: PropsWithChildren) {
  const store = useStore();
  const appSettings = useSettings();
  // Class pickers also search the user's other drives.
  const allDrives = useAllDrives();
  useRepairHome(allDrives);
  const drives = useStableSubjects(allDrives.drives);
  const settings = useMemo(
    () => ({ ...appSettings, drives }),
    [appSettings, drives],
  );
  const viewCatalogUrl = useViewCatalogUrl();
  const navigate = useNavigate();
  const navigateWithTransition = useNavigateWithTransition();
  const search = useSearch({ strict: false });
  const { history } = useRouter();
  const { rootWelcomeChromeHidden } = useRootWelcomeLayout();
  const value = useMemo<ResourceUIHost>(
    () => ({
      settings,
      search,
      navigate,
      // Dynamic resource paths cross the shell’s registered-route type boundary.
      navigateWithTransition: options =>
        navigateWithTransition(
          options as Parameters<typeof navigateWithTransition>[0],
        ),
      links,
      history,
      isRunningInTauri,
      loading,
      reportError: errorHandler,
      loadAtomicWasm,
      DriveApps,
      AppFrame,
      viewCatalogUrl,
      WorkspaceControls,
      ResourceCard: EmbeddedResource,
      errorFallback: ErrorFallback,
      TaskTimerControl: KanbanTaskTimerControl,
      TaskListView,
      TaskFields,
      TaskTitle,
      RowComments,
      openTaskGuide: row =>
        openTaskGuide(row, store, settings, navigateWithTransition),
      preferNativeTaskViews: viewCatalogUrl === DEFAULT_VIEW_CATALOG_URL,
      FeedbackButton,
      feedback: rootWelcomeChromeHidden ? (
        <Suspense fallback={null}>
          <FeedbackButton />
        </Suspense>
      ) : undefined,
    }),
    [
      settings,
      store,
      search,
      navigate,
      navigateWithTransition,
      history,
      rootWelcomeChromeHidden,
      viewCatalogUrl,
    ],
  );

  return (
    <ResourceUIHostProvider value={value}>{children}</ResourceUIHostProvider>
  );
}
