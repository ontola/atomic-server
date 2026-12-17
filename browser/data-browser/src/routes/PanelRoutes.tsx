import { createRoute } from '@tanstack/react-router';
import { core, urls } from '@tomic/react';
import { type ReactNode, useState } from 'react';
import { LuPlus } from 'react-icons/lu';
import { styled } from 'styled-components';
import { Button } from '@tomic/ui/components/Button';
import { LoaderBlock } from '@tomic/ui/components/Loader';
import { Input } from '@tomic/ui/components/forms/InputStyles';
import { useAISidebar } from '../components/AI/AISidebarContext';
import { ContainerNarrow } from '../components/Containers';
import { Dialog, useDialog } from '../components/Dialog';
import { Main } from '../components/Main';
import { useDriveChats } from '../components/SideBar/AIPanel';
import { ConversationLink } from '../components/SideBar/MessagesPanel';
import { useOntologies } from '../components/SideBar/OntologySideBar/OntologiesPanel';
import { Panel, panelTitle } from '../components/SideBar/usePanelList';
import { useConversations } from '../helpers/conversations/useConversations';
import { usePrivateDrive } from '../hooks/usePrivateDrive';
import { usePrivateDriveList } from '../hooks/usePrivateDriveList';
import { NewMessageDialogBody } from '../views/Conversation/NewMessageDialog';
import { UiHint } from '../components/UiHint';
import ResourceRow from '../views/ResourceRow';
import { pathNames } from './paths';
import { appRoute } from './RootRoutes';

function PanelPage({
  panel,
  action,
  children,
}: {
  panel: Panel;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Main>
      <ContainerNarrow>
        <Heading>
          <h1>{panelTitle(panel)}</h1>
          {action}
        </Heading>
        {children}
      </ContainerNarrow>
    </Main>
  );
}

function ResourceList({
  subjects,
  empty,
}: {
  subjects?: string[];
  empty: string;
}) {
  if (!subjects) return <LoaderBlock aria-busy='true' />;
  if (!subjects.length) return <p role='status'>{empty}</p>;

  return (
    <List>
      {subjects.map(subject => (
        <li key={subject}>
          <ResourceRow subject={subject} clickable tabbable />
        </li>
      ))}
    </List>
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
    <PanelPage panel={panel}>
      <ResourceList
        subjects={loading ? undefined : subjects}
        empty={
          favorites
            ? 'No favorites yet.'
            : 'Nothing has been shared with you yet.'
        }
      />
    </PanelPage>
  );
}

function AIChatsPage() {
  const { privateDrive } = usePrivateDrive();
  const chats = useDriveChats(privateDrive);
  const { openChat } = useAISidebar();

  return (
    <PanelPage
      panel={Panel.AIChats}
      action={
        <Button onClick={() => openChat(undefined, { withoutContext: true })}>
          <LuPlus aria-hidden /> New Chat
        </Button>
      }
    >
      <ResourceList subjects={chats} empty='No AI chats yet.' />
    </PanelPage>
  );
}

function MessagesPage() {
  const conversations = useConversations();
  const [dialog, show, close, visible] = useDialog();
  const [query, setQuery] = useState('');
  const [matches, setMatches] = useState<Record<string, boolean>>({});
  const noMatches =
    query.trim() && conversations.every(subject => matches[subject] === false);

  return (
    <PanelPage
      panel={Panel.Messages}
      action={
        <UiHint target='new-message'>
          <Button onClick={() => show()}>
            <LuPlus aria-hidden /> New message
          </Button>
        </UiHint>
      }
    >
      <Dialog {...dialog} width='30rem'>
        {visible && <NewMessageDialogBody onDone={close} />}
      </Dialog>
      {conversations.length ? (
        <>
          <Input
            type='search'
            aria-label='Search messages'
            placeholder='Search by name'
            value={query}
            onChange={event => setQuery(event.target.value)}
          />
          {noMatches && <p role='status'>No matches</p>}
          <Conversations>
            {conversations.map(subject => (
              <ConversationLink
                key={subject}
                subject={subject}
                query={query}
                onMatch={match =>
                  setMatches(previous =>
                    previous[subject] === match
                      ? previous
                      : { ...previous, [subject]: match },
                  )
                }
              />
            ))}
          </Conversations>
        </>
      ) : (
        <p role='status'>No messages yet.</p>
      )}
    </PanelPage>
  );
}

function OntologiesPage() {
  const ontologies = useOntologies();

  return (
    <PanelPage panel={Panel.Ontologies}>
      <ResourceList
        subjects={ontologies}
        empty='No ontologies in this drive.'
      />
    </PanelPage>
  );
}

const Heading = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 0.75rem;
  margin: 0.5rem 0 1.25rem;
  h1 {
    margin: 0;
  }
`;

const List = styled.ul`
  margin: 0;
  padding: 0;
  list-style: none;
  > li {
    display: flex;
    align-items: center;
    min-height: 2.75rem;
  }
`;

const Conversations = styled.div`
  margin-block: 0.75rem;
  > a > div {
    min-height: 2.75rem;
  }
`;

const getParentRoute = () => appRoute;

export const MessagesRoute = createRoute({
  getParentRoute,
  path: pathNames.messages,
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
