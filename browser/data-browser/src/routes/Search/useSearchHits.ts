import { useResources, useStore } from '@tomic/react';
import { useMemo } from 'react';
import { repeatedOpens } from '../../helpers/recentResources';
import { withoutUnavailable } from '@tomic/resource-ui/helpers/unavailableResources';
import { useStableSubjects } from '../../hooks/useStableSubjects';
import { rankSearchHits, searchableTitle } from './rankSearchHits';
import { useChatMatches } from './useChatMatches';

/** Drive indexes and local-only conversations supply candidates. Combine
 * them before filtering, ranking or limiting the visible list. */
export function useSearchHits(
  query: string,
  subjects: string[],
  {
    drive,
    includeChats,
    limit,
  }: {
    drive: string;
    includeChats: boolean;
    limit?: number;
  },
) {
  const store = useStore();
  const agent = store.getAgent()?.subject;
  // Take one snapshot per search session, never read storage per keystroke.
  const opens = useMemo(() => repeatedOpens(agent), [agent]);
  const { chats, history } = useChatMatches(query, includeChats);
  const chatBySubject = new Map(chats.map(chat => [chat.subject, chat]));
  const candidates = useStableSubjects([
    ...new Set([...subjects, ...chatBySubject.keys()]),
  ]);
  const resources = useResources(candidates);
  const { available, gone } = withoutUnavailable(
    store,
    drive,
    candidates,
    resources,
  );
  const { listed, matchedTitles } = rankSearchHits(
    query,
    available,
    subject =>
      chatBySubject.get(subject)?.title ??
      searchableTitle(resources.get(subject)),
    limit,
    opens,
  );

  return { listed, matchedTitles, resources, chatBySubject, gone, history };
}
