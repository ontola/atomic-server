import { useResources, useStore } from '@tomic/react';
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
  const chats = useChatMatches(query, includeChats);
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
  const listed = rankSearchHits(
    query,
    available,
    subject =>
      chatBySubject.get(subject)?.title ??
      searchableTitle(resources.get(subject)),
    limit,
  );

  return { listed, resources, chatBySubject, gone };
}
