import {
  core,
  useArray,
  useCurrentAgent,
  useResource,
  useResources,
} from '@tomic/react';
import { useMemo } from 'react';
import { agentMatchesQuery } from '../helpers/mentionSearch.js';
import { agentChoices, orderAgentOptions } from '../helpers/agentChoices.js';

const stableEmpty: string[] = [];

/**
 * The agents with direct read or write rights on the drive, and you, that
 * match what was typed (by name, shortname or subject). An agent's own data is
 * not part of the drive, so a search scoped to the drive never finds them; the
 * rights list is the one place the drive names them, and each is fetched by
 * subject. Empty when the picker is not for Agents.
 */
export function useDriveMembers(
  drive: string,
  classType: string | undefined,
  searchValue: string,
): string[] {
  const driveResource = useResource(drive);
  const [agent] = useCurrentAgent();
  const me = agent?.subject;
  const [writers = stableEmpty] = useArray(
    driveResource,
    core.properties.write,
  );
  const [readers = stableEmpty] = useArray(driveResource, core.properties.read);
  const wantsAgents = !classType || classType === core.classes.agent;

  const members = useMemo(
    () => (wantsAgents ? agentChoices(me, writers, readers) : stableEmpty),
    [wantsAgents, me, writers, readers],
  );
  const loaded = useResources(members);
  const needle = searchValue.trim().toLowerCase();

  return useMemo(() => {
    if (!needle) return members;

    return members.filter(subject => {
      return agentMatchesQuery(subject, loaded.get(subject), needle);
    });
  }, [members, loaded, needle]);
}

/**
 * The options an Agent picker shows: the drive's people (you first), then what
 * search found, with app identities last. Shared by the table cell and the
 * property table, so both offer the same people in the same order. For any
 * other class the search results pass through unchanged.
 */
export function useAgentOptions(
  drive: string,
  classType: string | undefined,
  searchValue: string,
  results: string[],
): string[] {
  const isAgentPicker = classType === core.classes.agent;
  // A class that is never an Agent's, so the hook offers no one.
  const members = useDriveMembers(
    drive,
    isAgentPicker ? core.classes.agent : core.classes.class,
    searchValue,
  );
  // Members too: an app identity can be granted on the drive itself.
  const all = useMemo(
    () => (isAgentPicker ? [...members, ...results] : stableEmpty),
    [isAgentPicker, members, results],
  );
  const loaded = useResources(all);

  return useMemo(
    () =>
      isAgentPicker ? orderAgentOptions(members, results, loaded) : results,
    [isAgentPicker, members, results, loaded],
  );
}
