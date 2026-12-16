// @wc-ignore-file
import { core, useResources, useStore } from '@tomic/react';
import { useStableSubjects } from '../../hooks/useStableSubjects';
import { useConversations } from '../../helpers/conversations/useConversations';
import { useAIChatMessages } from './aiChatMessages';
import { isUnavailableResource } from '@tomic/resource-ui/helpers/unavailableResources';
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
 * also match on readable text in the private drive, even in a fresh window.
 */
export function useChatMatches(
  query: string,
  enabled: boolean,
  scope?: string,
): ChatMatch[] {
  const store = useStore();
  const me = store.getAgent()?.subject;
  const { privateDrive } = usePrivateDrive();
  const dms = useStableSubjects(useConversations());
  const allChats = useDriveChats(privateDrive);
  const aiChats = useStableSubjects(
    scope ? allChats.filter(chat => chat === scope) : allChats,
  );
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

  const searching = enabled && query.trim() !== '';
  const lines = useAIChatMessages(privateDrive, aiChats, searching, scope);

  if (!searching) return [];

  const candidates: ChatCandidate[] = [
    ...(scope ? [] : dms).map(
      (subject): ChatCandidate => ({
        subject,
        kind: 'dm',
        names: membersOf(subject).map(
          member => memberResources.get(member)?.title ?? member,
        ),
      }),
    ),
    ...aiChats
      .filter(subject => {
        const chat = aiResources.get(subject);

        return (
          chat &&
          !chat.error &&
          !isUnavailableResource(store, privateDrive, chat)
        );
      })
      .map(
        (subject): ChatCandidate => ({
          subject,
          kind: 'ai',
          names: scope ? [] : [aiResources.get(subject)?.title ?? ''],
          messages: lines.get(subject),
        }),
      ),
  ];

  return findChatMatches(query, candidates);
}
