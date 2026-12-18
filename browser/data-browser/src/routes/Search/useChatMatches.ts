// @wc-ignore-file
import { core, useResources, useStore } from '@tomic/react';
import { useStableSubjects } from '../../hooks/useStableSubjects';
import { useConversations } from '../../helpers/conversations/useConversations';
import { knownPages, scopeKey } from '@tomic/resource-ui/helpers/chatLog';
import { usePrivateDrive } from '../../hooks/usePrivateDrive';
import { useDriveChats } from '../../components/SideBar/AIPanel';
import {
  entryText,
  findChatMatches,
  type ChatCandidate,
  type ChatMatch,
} from './chatMatches';

/**
 * The signed-in person's DMs and AI chats that match `query`, which the drive
 * search cannot find: DMs are end-to-end encrypted in drives of their own and
 * AI chats live in the private drive.
 *
 * DMs match on member names only. Their messages are sealed, and decrypting
 * every message of every conversation for a search is not worth it. AI chats
 * also match on messages, but only pages this session already loaded.
 */
export function useChatMatches(query: string, enabled: boolean): ChatMatch[] {
  const { privateDrive } = usePrivateDrive();

  return useChatMatchesFor(
    enabled ? query : '',
    useConversations(),
    useDriveChats(privateDrive),
  );
}

/** The global search and full pages use the same local-only chat index.
 * A panel supplies just its own subjects and only subscribes during search. */
export function useChatMatchesFor(
  query: string,
  conversations: string[],
  chats: string[],
): ChatMatch[] {
  const store = useStore();
  const me = store.getAgent()?.subject;
  const dms = useStableSubjects(conversations);
  const aiChats = useStableSubjects(chats);
  const dmResources = useResources(dms);
  const aiResources = useResources(aiChats);

  const membersOf = (subject: string): string[] => {
    const read = dmResources.get(subject)?.get(core.properties.read);

    return Array.isArray(read)
      ? (read as string[]).filter(member => member !== me)
      : [];
  };

  const memberList = useStableSubjects([
    ...new Set(dms.flatMap(subject => membersOf(subject))),
  ]);
  const memberResources = useResources(memberList);

  if (query.trim() === '') return [];

  const candidates: ChatCandidate[] = [
    ...dms.map(
      (subject): ChatCandidate => ({
        subject,
        kind: 'dm',
        names: membersOf(subject).map(
          member => memberResources.get(member)?.title ?? member,
        ),
      }),
    ),
    ...aiChats.map(
      (subject): ChatCandidate => ({
        subject,
        kind: 'ai',
        names: [aiResources.get(subject)?.title ?? ''],
        texts: loadedMessageTexts(store, subject),
      }),
    ),
  ];

  return findChatMatches(query, candidates);
}

/** Text of the pages of an AI chat this client already knows and has in
 *  memory; nothing is fetched. */
export function loadedMessageTexts(
  store: ReturnType<typeof useStore>,
  chat: string,
): string[] {
  return knownPages(store, scopeKey(core.properties.parent, chat)).flatMap(
    page =>
      store.resources
        .get(page)
        ?.listChatLogEntries()
        .map(({ entry }) => entryText(entry)) ?? [],
  );
}
