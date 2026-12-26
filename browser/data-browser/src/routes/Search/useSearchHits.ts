import { conversations, server, useResources, useStore } from '@tomic/react';
import { useMemo } from 'react';
import { repeatedOpens } from '../../helpers/recentResources';
import { withoutUnavailable } from '@tomic/resource-ui/helpers/unavailableResources';
import { sameDrive } from '../../helpers/driveSubjects';
import { useStableSubjects } from '../../hooks/useStableSubjects';
import { rankSearchHits, searchableTitle } from './rankSearchHits';
import { useChatMatches } from './useChatMatches';

const NO_DRIVES: string[] = [];

/** Drive indexes and local-only conversations supply candidates. Combine
 * them before filtering, ranking or limiting the visible list. */
export function useSearchHits(
  query: string,
  subjects: string[],
  {
    drive,
    includeChats,
    limit,
    drives = NO_DRIVES,
    driveNames,
  }: {
    drive: string;
    includeChats: boolean;
    limit?: number;
    /** Drives of this person. Other than the current one, they rank higher. */
    drives?: string[];
    /** Names of the drives among `subjects` that may not be loaded. */
    driveNames?: ReadonlyMap<string, string>;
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
  const usable = new Set(available);
  // A drive that is on another server can't be loaded from here, but
  // switching to it connects to that server.
  const openable = candidates.filter(
    subject =>
      usable.has(subject) ||
      (driveNames?.has(subject) &&
        !!resources.get(subject)?.error &&
        !store.isDestroyed(subject)),
  );

  // Also a drive that is not in the person's own list, like in the recents.
  // A conversation is stored as a drive, but is opened, never switched to.
  const isDrive = (subject: string) => {
    const resource = resources.get(subject);
    if (resource?.hasClasses(conversations.classes.conversation)) return false;

    return (
      !!resource?.hasClasses(server.classes.drive) ||
      drives.some(other => sameDrive(subject, other))
    );
  };

  const isOtherDrive = (subject: string) =>
    isDrive(subject) && !sameDrive(subject, drive);
  const { listed, matchedTitles } = rankSearchHits(
    query,
    openable,
    subject =>
      chatBySubject.get(subject)?.title ??
      driveNames?.get(subject) ??
      searchableTitle(resources.get(subject)),
    limit,
    opens,
    isOtherDrive,
  );

  return {
    listed,
    matchedTitles,
    resources,
    chatBySubject,
    gone,
    history,
    isDrive,
    isOtherDrive,
  };
}
