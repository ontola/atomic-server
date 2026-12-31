import { useWebsiteClass } from '@chunks/Website/useWebsiteClass';
import { useEffect, useState, lazy, Suspense } from 'react';
import {
  useResource,
  useResourceSnapshot,
  dataBrowser,
  collections,
  server,
  core,
  ai,
  forms,
  notifications,
  conversations,
  useArray,
  useString,
} from '@tomic/react';
import { useNavigate } from '@tanstack/react-router';
import { paths } from '../routes/paths';
import { useOwningOrOpenDrive } from '@tomic/resource-ui/hooks/useOwningDrive';
import { useSettings } from '../helpers/AppSettings';
import { useLiveOutsideSelectedDrive } from '../hooks/useLiveOutsideSelectedDrive';
import { addRecentResource } from '../helpers/recentResources';
import { isDrivePlaceholder } from '../components/Drives/useDrivePresentation';

import Collection from '../views/CollectionPage';
import EndpointPage from './EndpointPage';
import DrivePage from './Drive/DrivePage';
import InvitePage from './InvitePage';
import { DocumentPage } from './DocumentPage';
import ErrorPage, { ErrorBoundary } from './ErrorPage';
import { ResourceNotice } from './ResourceNotice';
import { Subtitle } from './getting-started/chrome';
import { ClassPage } from './ClassPage';
import { FilePage } from './File/FilePage';
import AgentPage from './AgentPage';
import { ResourcePageDefault } from './ResourcePageDefault';
import { Spinner } from '../components/Spinner';
import { ChatRoomPage } from './ChatRoomPage';
import { ConversationPage } from './Conversation/ConversationPage';
import {
  NotificationList,
  NotificationPage,
} from '../components/Notifications/NotificationList';
import { MessagePage } from './MessagePage';
import { ChatLogPage } from './ChatLogPage';
import { ImporterPage } from './ImporterPage.jsx';
import { FolderPage } from './FolderPage';
import { ArticlePage } from './Article';
import { ForkBar } from '../components/ForkBar';
import { PendingForks } from '../components/PendingForks';
import { Main } from '../components/Main';
import { TagPage } from './TagPage/TagPage';
import { DocumentV2FullPage } from './Document/DocumentV2FullPage';
import { canvas } from '@tomic/lib';
import { InstallationPage } from '@views/Installation/InstallationPage';
import { useCustomViews } from '@components/CustomViewProvider';
import { PluginView } from './PluginView/PluginView';
import { MeetingPage } from './Meeting/MeetingPage';
import { useIsPlugin } from '@chunks/PluginRuns/PluginSection';
import { useAppClass } from '@chunks/PluginRuns/useDriveClass';
// Not lazy: it renders on every page, and a lazy component suspends the first
// render even when its chunk is cached. React then holds the page behind a
// loader for at least 300 ms, which is the first thing a reload shows.
import { ImportResolutionNotice } from '@chunks/PluginRuns/ImportResolutionNotice';

const TablePage = lazy(() =>
  import('@tomic/table-page/TablePage/index').then(m => ({
    default: m.TablePage,
  })),
);

const DashboardPage = lazy(() =>
  import('@tomic/table-page/DashboardPage/index').then(m => ({
    default: m.DashboardPage,
  })),
);

const WebsiteExportPage = lazy(() =>
  import('@chunks/Website/WebsiteExportPage').then(m => ({
    default: m.WebsiteExportPage,
  })),
);
const WebsitePage = lazy(() =>
  import('@chunks/Website/WebsitePage').then(m => ({ default: m.WebsitePage })),
);

const AtomicPluginPage = lazy(() =>
  import('@chunks/PluginRuns/PluginPage').then(m => ({
    default: m.PluginPage,
  })),
);

const OntologyPage = lazy(() =>
  import('./OntologyPage').then(m => ({ default: m.OntologyPage })),
);

const AIChatPage = lazy(() =>
  import('@views/AIChat/AIChatPage').then(m => ({ default: m.AIChatPage })),
);

const CanvasPage = lazy(() =>
  import('./Canvas/CanvasPage').then(m => ({ default: m.CanvasPage })),
);

const AppPage = lazy(() =>
  import('../chunks/AppPage').then(m => ({ default: m.AppPage })),
);

const AppResourcePage = lazy(() =>
  import('../chunks/AppPage').then(m => ({ default: m.AppResourcePage })),
);

const FormBuilderPage = lazy(() =>
  import('../chunks/FormBuilder').then(m => ({ default: m.FormBuilderPage })),
);

/** These properties are passed to every View at Page level */
export type { ResourcePageProps } from '@tomic/resource-ui/ResourceUIHost';
import type { ResourcePageProps } from '@tomic/resource-ui/ResourceUIHost';

type Props = {
  subject: string;
  /** Only record full-page navigation after the requested drive is active. */
  remember?: boolean;
  websiteVersion?: string;
  header?: React.ReactNode;
};

/**
 * Renders a Resource and all its Properties. Title
 * is rendered prominently at the top. If the Resource has a
 * particular Class, it will render a different Component.
 */
const ResourcePage: React.FC<Props> = ({ header, ...props }) => (
  <Main subject={props.subject}>
    {header}
    <ResourceContent {...props} />
  </Main>
);

function ResourceContent({
  subject,
  websiteVersion,
  remember,
}: Omit<Props, 'header'>) {
  const {
    resource,
    loading: resourceLoading,
    error,
  } = useResourceSnapshot(subject);
  const { getPluginForClass, getUIPluginData, loading } = useCustomViews();
  const [isAList] = useArray(resource, core.properties.isA);
  const isA = isAList[0];
  const { drive, agent } = useSettings();
  const placeholder = isDrivePlaceholder(subject, drive, isAList);
  const waiting = !error && (resourceLoading || placeholder);
  // App and plugin classes are minted per drive, and a link can lead into
  // another drive than the open one.
  const ownDrive = useOwningOrOpenDrive(error ? undefined : subject);
  // The socket pushes the selected drive only (#3357).
  useLiveOutsideSelectedDrive(error ? undefined : subject, ownDrive);
  const isPlugin = useIsPlugin(resource, ownDrive);
  const appClass = useAppClass(ownDrive);
  // The drive's schema can be unread on a device that has only part of the
  // drive (the embedded app has no server to ask), so an app is also known
  // by its class: the plugin schema's `app`.
  const classResource = useResource(isA);
  const [classShortname] = useString(classResource, core.properties.shortname);
  const websiteClass = useWebsiteClass(isAList.join('|'));
  const websiteExportClass = useWebsiteClass(
    isAList.join('|'),
    'website-export',
  );

  // The body can have an inert attribute when the user navigated from an open dialog.
  // we remove it to make the page interactive again.
  useEffect(() => {
    document.body.removeAttribute('inert');
  }, []);

  // Guard against stuck `loading=true` placeholders. If the request orphans
  // (e.g. the server responds under a different normalized subject), the
  // `.loading` flag stays true forever. Surface a real error after 15s so the
  // user isn't staring at a spinner indefinitely.
  const [loadingExceeded, setLoadingExceeded] = useState(false);

  useEffect(() => {
    if (!waiting) {
      setLoadingExceeded(false);

      return;
    }

    const id = setTimeout(() => setLoadingExceeded(true), 15000);

    return () => clearTimeout(id);
  }, [waiting, subject]);

  // Once a subject has rendered its real view, a later `loading` flip (a
  // background refetch of the SAME subject — e.g. a POST that touches its
  // own resource, like an invite accept) must not fall through to the
  // spinner branch below: that branch renders a different component at
  // this position, so React unmounts the live view and remounts it once
  // loading clears, losing all of its component state (in-flight promises'
  // closures now update a dead instance). Only show the spinner for a
  // subject that hasn't loaded yet; resets when `subject` changes so a
  // genuine navigation still gets its spinner.
  const [loadedSubject, setLoadedSubject] = useState<string | undefined>(
    undefined,
  );

  useEffect(() => {
    if (!waiting && !error) {
      setLoadedSubject(subject);
    }
  }, [waiting, error, subject]);

  const hasLoadedThisSubject = loadedSubject === subject;

  useEffect(() => {
    if (remember && drive && hasLoadedThisSubject) {
      addRecentResource(agent?.subject, drive, subject);
    }
  }, [remember, drive, hasLoadedThisSubject, agent?.subject, subject]);

  if (waiting && !loadingExceeded && (placeholder || !hasLoadedThisSubject)) {
    return <Spinner centered />;
  }

  if (error || (placeholder && loadingExceeded)) {
    return <ErrorPage resource={resource} error={error} />;
  }

  if (resourceLoading && loadingExceeded) {
    return (
      <ResourceNotice busy title='Still loading…' subject={subject}>
        <Subtitle>
          This page has not loaded after 15 seconds. It may not exist, or the
          server may be unreachable. It opens by itself once it arrives.
        </Subtitle>
      </ResourceNotice>
    );
  }

  let ReturnComponent = selectComponent(isA);

  if (ReturnComponent === ResourcePageDefault) {
    if (loading) return null;

    if (
      (websiteClass && resource.hasClasses(websiteClass)) ||
      (websiteExportClass && resource.hasClasses(websiteExportClass))
    ) {
      return (
        <ErrorBoundary>
          <Suspense fallback={<Spinner centered />}>
            {websiteExportClass ? (
              <WebsiteExportPage resource={resource} />
            ) : (
              <>
                {websiteVersion ? (
                  <WebsiteExportPage
                    resource={resource}
                    deployment={websiteVersion}
                  />
                ) : (
                  <WebsitePage resource={resource} />
                )}
              </>
            )}
          </Suspense>
        </ErrorBoundary>
      );
    }

    // Like a plugin's, an app's class is minted per drive, so it cannot be a
    // case in `selectComponent`. An app opens to its own view.
    if (
      (appClass !== undefined && resource.hasClasses(appClass)) ||
      (appClass === undefined && classShortname === 'app')
    ) {
      return (
        <ErrorBoundary>
          <Suspense fallback={<Spinner centered />}>
            <AppPage resource={resource} />
          </Suspense>
        </ErrorBoundary>
      );
    }

    // A plugin's class is minted per drive, so it has no fixed subject and
    // cannot be a case in `selectComponent`. It gets a real page all the same.
    if (isPlugin && ownDrive) {
      return (
        <ErrorBoundary>
          <Suspense fallback={<Spinner centered />}>
            <AtomicPluginPage resource={resource} drive={ownDrive} />
          </Suspense>
        </ErrorBoundary>
      );
    }

    // These views are installed in the open drive, so that is their drive.
    const plugin = getPluginForClass(isA);
    const packagedView = plugin ? getUIPluginData(plugin)?.app : undefined;

    if (packagedView && drive) {
      return (
        <ErrorBoundary>
          <Suspense fallback={<Spinner centered />}>
            <AppResourcePage
              app={packagedView}
              drive={drive}
              resource={subject}
            />
          </Suspense>
        </ErrorBoundary>
      );
    }

    if (plugin) {
      return (
        <ErrorBoundary>
          <Suspense fallback={<Spinner centered />}>
            <PluginView resource={resource} plugin={plugin} />
          </Suspense>
        </ErrorBoundary>
      );
    }
  }

  return (
    <ErrorBoundary>
      <Suspense fallback={<Spinner centered />}>
        {/* A fork renders through its content class's own view, so the bar is
              the only thing telling you this is not the original. */}
        <ForkBar resource={resource} />
        {/* And on the original: the forks proposing changes to it. */}
        <PendingForks resource={resource} />
        <ImportResolutionNotice resource={resource} />
        <ReturnComponent resource={resource} />
      </Suspense>
    </ErrorBoundary>
  );
}

/**
 * A Redirect has two origins. The answer to accepting an invite is never stored
 * and has no `parent`: `InvitePage` keeps the page while it finishes the
 * sign-in. One left behind by "Move..." is stored where the original lived, so
 * it keeps its `parent`: follow its `destination`.
 */
const RedirectPage: React.FC<ResourcePageProps> = ({ resource }) => {
  const navigate = useNavigate();
  const [parent] = useString(resource, core.properties.parent);
  const [destination] = useString(resource, server.properties.destination);
  const follow = !!parent && !!destination;

  useEffect(() => {
    if (follow) {
      navigate({
        to: paths.show,
        search: { subject: destination },
        replace: true,
      });
    }
  }, [follow, destination, navigate]);

  return follow ? <Spinner /> : <InvitePage resource={resource} />;
};

function selectComponent(klass: string | undefined) {
  switch (klass) {
    case collections.classes.collection:
      return Collection;
    case server.classes.endpoint:
      return EndpointPage;
    case server.classes.drive:
      return DrivePage;
    case server.classes.invite:
      return InvitePage;
    case server.classes.redirect:
      return RedirectPage;
    case dataBrowser.classes.document:
      return DocumentPage;
    case core.classes.class:
      return ClassPage;
    case server.classes.file:
      return FilePage;
    case core.classes.agent:
      return AgentPage;
    case dataBrowser.classes.chatroom:
      return ChatRoomPage;
    case conversations.classes.conversation:
      return ConversationPage;
    case dataBrowser.classes.message:
      return MessagePage;
    case dataBrowser.classes.chatLog:
      return ChatLogPage;
    case dataBrowser.classes.importer:
      return ImporterPage;
    case dataBrowser.classes.folder:
      return FolderPage;
    case dataBrowser.classes.article:
      return ArticlePage;
    case dataBrowser.classes.table:
      return TablePage;
    case dataBrowser.classes.dashboard:
      return DashboardPage;
    case core.classes.ontology:
      return OntologyPage;
    case dataBrowser.classes.tag:
      return TagPage;
    case ai.classes.aiChat:
      return AIChatPage;
    case dataBrowser.classes.documentV2:
      return DocumentV2FullPage;
    case dataBrowser.classes.meeting:
      return MeetingPage;
    case canvas.classes.canvas:
      return CanvasPage;
    case forms.classes.form:
      return FormBuilderPage;
    case notifications.classes.inbox:
      return NotificationList;
    case notifications.classes.notification:
      return NotificationPage;
    case server.classes.installation:
      return InstallationPage;
    default:
      return ResourcePageDefault;
  }
}

export default ResourcePage;
