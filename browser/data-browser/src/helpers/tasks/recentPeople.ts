import { conversations, sameAgent, type Store } from '@tomic/react';
import { includesAgent } from '@tomic/resource-ui/helpers/agentChoices';
import { getRecentResources } from '../recentResources';
import { membersOf } from '../conversations/conversationMembers';
import { getHiddenConversations } from '../conversations/hiddenConversations';

const key = (me: string, drive: string) =>
  'atomic.recent-assignees:' + JSON.stringify([me, drive]);

export function recentAssignees(me: string, drive: string): string[] {
  try {
    const saved: unknown = JSON.parse(
      localStorage.getItem(key(me, drive)) ?? '[]',
    );

    return Array.isArray(saved)
      ? saved.filter((s): s is string => typeof s === 'string')
      : [];
  } catch {
    return [];
  }
}

/** Remember only successful picks, privately on this device. */
export function rememberAssignee(me: string, drive: string, person: string) {
  if (sameAgent(me, person)) return;

  try {
    const others = recentAssignees(me, drive).filter(
      s => !sameAgent(s, person),
    );
    localStorage.setItem(
      key(me, drive),
      JSON.stringify([person, ...others].slice(0, 20)),
    );
  } catch {
    // Saving a task must still work when browser storage is unavailable.
  }
}

/** Rank successful picks first, then recently opened profiles and one-to-one
 * conversations. Never fetch resources just to inspect someone's history. */
export function recentPeople(
  store: Store,
  me: string,
  drive: string,
): string[] {
  const people = recentAssignees(me, drive);
  const hidden = getHiddenConversations(me);

  for (const subject of getRecentResources(me, drive)) {
    if (typeof subject !== 'string' || hidden.includes(subject)) continue;
    const resource = store.resources.get(store.normalizeSubject(subject));

    if (
      resource?.isReady() &&
      resource.hasClasses(conversations.classes.conversation)
    ) {
      const members = membersOf(resource);

      if (members?.length === 2 && includesAgent(members, me)) {
        people.push(...members.filter(s => !sameAgent(s, me)));
      }
    } else {
      // Only a profile will match a member in the rights list below.
      people.push(subject);
    }
  }

  return people;
}

/** History determines order only. The task drive determines eligibility. */
export function suggestPeople(
  members: string[],
  history: string[],
  excluded: string[],
  limit = 5,
) {
  const eligible = members.filter(s => !includesAgent(excluded, s));
  const recent: string[] = [];

  for (const subject of history) {
    const member = eligible.find(s => sameAgent(s, subject));
    if (member && !recent.includes(member)) recent.push(member);
    if (recent.length === limit) break;
  }

  return {
    recent,
    others: eligible
      .filter(s => !recent.includes(s))
      .slice(0, limit - recent.length),
  };
}
