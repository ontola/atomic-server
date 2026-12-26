import { createRoute } from '@tanstack/react-router';
import { core, urls } from '@tomic/react';
import { useEffect, type ComponentProps } from 'react';
import { useAISettings } from '../components/AI/AISettingsContext';
import { useAISidebar } from '../components/AI/AISidebarContext';
import { Dialog, useDialog } from '../components/Dialog';
import { Main } from '../components/Main';
import { DriveLoadNotice } from '../components/Drives/DriveLoadNotice';
import {
  PanelPage,
  PanelList,
  PanelResourceRow,
  PanelCreate,
  PanelEmpty,
} from '../components/PanelPage/PanelPage';
import {
  PanelFailures,
  usePanelFailures,
} from '../components/PanelPage/PanelFailures';
import {
  usePanelSearch,
  useFilteredResources,
} from '../components/PanelPage/usePanelSearch';
import { useDriveChats } from '../components/SideBar/AIPanel';
import { ConversationLink } from '../components/SideBar/MessagesPanel';
import { useOntologies } from '../components/SideBar/OntologySideBar/OntologiesPanel';
import { Panel } from '../components/SideBar/usePanelList';
import { showWebAI } from '../embed/settings';
import { useSettings } from '../helpers/AppSettings';
import {
  useConversations,
  useConversationsNotice,
} from '../helpers/conversations/useConversations';
import { useNavigateWithTransition } from '../hooks/useNavigateWithTransition';
import { usePrivateDrive } from '../hooks/usePrivateDrive';
import { usePrivateDriveList } from '../hooks/usePrivateDriveList';
import { NewMessageDialogBody } from '../views/Conversation/NewMessageDialog';
import { useChatMatchesFor } from './Search/useChatMatches';
import { pathNames, paths } from './paths';
import { appRoute } from './RootRoutes';

function ResourcePanel({
  panel,
  subjects,
  drive,
  empty,
  notice,
  create,
}: {
  panel: Panel;
  subjects?: string[];
  /** The drive all subjects are in, when that is known. */
  drive?: string;
  empty: string;
  /** Why the subjects are not known. Shown while there are none. */
  notice?: ComponentProps<typeof DriveLoadNotice>;
  create?: React.ReactNode;
}) {
  const search = usePanelSearch();
  const messages = panel === Panel.Messages;
  const ai = panel === Panel.AIChats;
  const searchChats = search.term && (messages || ai);
  const candidates = searchChats && subjects ? subjects : [];
  const matches = useChatMatchesFor(
    search.term,
    messages ? candidates : [],
    ai ? candidates : [],
  );
  const resources = useFilteredResources(
    search,
    searchChats ? [] : (subjects ?? []),
  );
  const results = searchChats ? matches.map(hit => hit.subject) : resources;
  // A conversation has a row of its own for one that did not load.
  const failures = usePanelFailures(messages ? [] : (subjects ?? []), drive);
  const items = results.filter(subject => !failures.failed.includes(subject));
  const unknown = subjects?.length ? undefined : notice;

  return (
    <Main>
      <PanelPage
        panel={panel}
        search={search}
        create={create}
        placeholder={messages ? 'Search by name' : undefined}
      >
        <PanelList
          items={items}
          loading={!subjects}
          empty={
            // Nothing could be read, which is not the same as nothing there.
            unknown || (failures.failed.length && !search.term) ? undefined : (
              <PanelEmpty search={search} title={empty} />
            )
          }
        >
          {subject => (
            <PanelResourceRow key={subject} subject={subject}>
              {messages ? <ConversationLink subject={subject} /> : undefined}
            </PanelResourceRow>
          )}
        </PanelList>
        {unknown && <DriveLoadNotice {...unknown} />}
        <PanelFailures {...failures} />
      </PanelPage>
    </Main>
  );
}

function PrivateList({
  panel,
}: {
  panel: Panel.Favorites | Panel.SharedWithMe;
}) {
  const favorites = panel === Panel.Favorites;
  const [subjects, , , { loading }] = usePrivateDriveList(
    favorites ? urls.properties.favorites : core.properties.sharedWithMe,
  );

  return (
    <ResourcePanel
      panel={panel}
      subjects={loading ? undefined : subjects}
      empty={
        favorites
          ? 'No favorites yet.'
          : 'Nothing has been shared with you yet.'
      }
    />
  );
}

function AIChatsPage() {
  const { agent } = useSettings();
  const navigate = useNavigateWithTransition();
  const { privateDrive, loading } = usePrivateDrive();
  const chats = useDriveChats(privateDrive);
  const { openChat } = useAISidebar();
  const { enableAI } = useAISettings();

  function newChat() {
    // Hosted guests can sign in or configure a provider here. Keep an
    // explicit choice to disable AI until the user changes it in Settings.
    if (!enableAI) return navigate(paths.aiSettings);
    openChat(undefined, { withoutContext: true });
  }

  return (
    <ResourcePanel
      panel={Panel.AIChats}
      subjects={loading ? undefined : chats}
      drive={privateDrive}
      empty='No AI chats yet.'
      create={
        agent &&
        showWebAI() && <PanelCreate onClick={newChat}>New Chat</PanelCreate>
      }
    />
  );
}

function MessagesPage() {
  const conversations = useConversations();
  const notice = useConversationsNotice();
  const [dialog, show, close, visible] = useDialog();
  const compose = MessagesRoute.useSearch({ select: search => search.new });
  const navigate = MessagesRoute.useNavigate();

  // A link can ask for a new message. Used once, so going back or reloading
  // does not open it again.
  useEffect(() => {
    if (!compose) return;
    show();
    void navigate({ search: {}, replace: true });
  }, [compose, show, navigate]);

  return (
    <>
      <ResourcePanel
        panel={Panel.Messages}
        subjects={conversations}
        empty='No messages yet.'
        notice={notice}
        create={<PanelCreate onClick={() => show()}>New message</PanelCreate>}
      />
      <Dialog {...dialog} width='30rem'>
        {visible && <NewMessageDialogBody onDone={close} />}
      </Dialog>
    </>
  );
}

function OntologiesPage() {
  const ontologies = useOntologies();

  return (
    <ResourcePanel
      panel={Panel.Ontologies}
      subjects={ontologies}
      empty='No ontologies in this drive.'
    />
  );
}

const getParentRoute = () => appRoute;

export const MessagesRoute = createRoute({
  getParentRoute,
  path: pathNames.messages,
  validateSearch: (search: Record<string, unknown>): { new?: true } =>
    search.new === true || search.new === 'true' ? { new: true } : {},
  component: MessagesPage,
});
export const AIChatsRoute = createRoute({
  getParentRoute,
  path: pathNames.aiChats,
  component: AIChatsPage,
});
export const FavoritesRoute = createRoute({
  getParentRoute,
  path: pathNames.favorites,
  component: () => <PrivateList panel={Panel.Favorites} />,
});
export const SharedWithMeRoute = createRoute({
  getParentRoute,
  path: pathNames.sharedWithMe,
  component: () => <PrivateList panel={Panel.SharedWithMe} />,
});
export const OntologiesRoute = createRoute({
  getParentRoute,
  path: pathNames.ontologies,
  component: OntologiesPage,
});
