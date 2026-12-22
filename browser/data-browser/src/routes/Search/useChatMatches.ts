// @wc-ignore-file
import { core, useResources, useStore } from '@tomic/react';
import { useStableSubjects } from '../../hooks/useStableSubjects';
import { useConversations } from '../../helpers/conversations/useConversations';
import { loadedMessages } from './loadedMessageTexts';
import { useAIChatHistory } from './aiChatMessages';
import { searchableTitle } from './rankSearchHits';
import { usePrivateDrive } from '../../hooks/usePrivateDrive';
import { useDriveChats } from '../../components/SideBar/AIPanel';
import {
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
 * also match on messages: the pages this session loaded plus the most recent
 * log pages of the private drive (`useAIChatHistory`).
 */
export function useChatMatches(query: string, enabled: boolean) {
  const { privateDrive } = usePrivateDrive();
  const aiChats = useDriveChats(privateDrive);
  const searching = enabled && query.trim() !== '';
  const history = useAIChatHistory(privateDrive, aiChats, searching);
  const chats = useChatMatchesFor(
    searching ? query : '',
    useConversations(),
    aiChats,
    history.listed,
  );

  return { chats, history: { ...history, more: searching && history.more } };
}

/** The global search and full pages use the same local-only chat index.
 * A panel supplies just its own subjects and only subscribes during search. */
export function useChatMatchesFor(
  query: string,
  conversations: string[],
  chats: string[],
  /** Bumped when the history search remembered more pages. */
  listed = 0,
): ChatMatch[] {
  const store = useStore();
  const me = store.getAgent()?.subject;
  const dms = useStableSubjects(query.trim() ? conversations : []);
  const aiChats = useStableSubjects(query.trim() ? chats : []);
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

  // Read `listed` here: the store's pages are not reactive, so this is what
  // makes the compiled component match again once older pages arrived.
  if (query.trim() === '' || listed < 0) return [];

  const candidates: ChatCandidate[] = [
    ...dms.map(
      (subject): ChatCandidate => ({
        subject,
        kind: 'dm',
        names: membersOf(subject).flatMap(
          member => searchableTitle(memberResources.get(member)) ?? [],
        ),
      }),
    ),
    ...aiChats.map(
      (subject): ChatCandidate => ({
        subject,
        kind: 'ai',
        names: [searchableTitle(aiResources.get(subject)) ?? ''],
        messages: () => loadedMessages(store, subject),
      }),
    ),
  ];

  return findChatMatches(query, candidates);
}
