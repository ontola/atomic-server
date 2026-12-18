// @wc-ignore-file
import { core, useResources, useStore } from '@tomic/react';
import { useStableSubjects } from '../../hooks/useStableSubjects';
import { useConversations } from '../../helpers/conversations/useConversations';
import { loadedMessageTexts } from './loadedMessageTexts';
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

  if (query.trim() === '') return [];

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
        texts: () => loadedMessageTexts(store, subject),
      }),
    ),
  ];

  return findChatMatches(query, candidates);
}
