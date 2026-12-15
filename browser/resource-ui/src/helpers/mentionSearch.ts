import {
  core,
  isAgentSubject,
  sameAgent,
  type Resource,
  type Store,
} from '@tomic/react';
import { agentChoices } from './agentChoices.js';
import { getRecentResources } from './recentResources.js';
import { isUnavailableResource } from './unavailableResources.js';

export const MAX_MENTION_SUGGESTIONS = 10;
const SEARCH_MARGIN = 5;

/** With nothing typed yet, offer what the user opened recently in this drive,
 * topped up with the drive's own children so a fresh drive isn't empty. */
const getSubjectsWithoutQuery = async (
  store: Store,
  drive: string,
  exclude: string | undefined,
): Promise<string[]> => {
  const subjects = getRecentResources(store.getAgent()?.subject, drive).filter(
    s => s !== exclude,
  );

  if (subjects.length < MAX_MENTION_SUGGESTIONS) {
    try {
      const driveResource = await store.getResource(drive);
      const children = await driveResource.getChildrenCollection(
        MAX_MENTION_SUGGESTIONS,
      );

      for (const child of await children.getMembersOnPage(0)) {
        if (child !== exclude && !subjects.includes(child)) {
          subjects.push(child);
        }
      }
    } catch (e) {
      console.error('Could not list drive children for @ mentions', e);
    }
  }

  const resources = await Promise.all(
    subjects.map(subject => store.getResource(subject)),
  );

  // Recents can point at resources that were deleted or are no longer
  // readable since they were opened.
  return resources
    .filter(r => !r.error && r.title && !isUnavailableResource(store, drive, r))
    .slice(0, MAX_MENTION_SUGGESTIONS)
    .map(r => r.subject);
};

/** Search hits that are not deleted or trashed since they were indexed. */
const withoutUnavailableHits = async (
  store: Store,
  drive: string,
  subjects: string[],
): Promise<string[]> => {
  const resources = await Promise.all(subjects.map(s => store.getResource(s)));

  return subjects
    .filter((_, i) => !isUnavailableResource(store, drive, resources[i]))
    .slice(0, MAX_MENTION_SUGGESTIONS);
};

/** Subjects to offer for an `@` mention in `drive`: a search for `query`, or
 * recent/child resources when nothing is typed yet. Shared by the document
 * editor and the chat composer. */
export const findMentionSubjects = async (
  store: Store,
  drive: string,
  query: string,
  exclude?: string,
): Promise<string[]> =>
  query.trim()
    ? withoutUnavailableHits(
        store,
        drive,
        await store.search(query.toLowerCase(), {
          // A few extra hits, so dropping stale ones doesn't shrink the list.
          limit: MAX_MENTION_SUGGESTIONS + SEARCH_MARGIN,
          // Including the results could lead to weird behavior when the document itself is returned from the server.
          include: false,
          parents: [drive],
        }),
      )
    : getSubjectsWithoutQuery(store, drive, exclude);

/** Whether an agent matches a (lowercased, trimmed) typed query by subject,
 * name or shortname. Shared with the table cell resource search. */
export const agentMatchesQuery = (
  subject: string,
  resource: Resource | undefined,
  needle: string,
): boolean => {
  const name = String(resource?.get(core.properties.name) ?? '');
  const shortname = String(resource?.get(core.properties.shortname) ?? '');

  return (
    subject.toLowerCase().includes(needle) ||
    name.toLowerCase().includes(needle) ||
    shortname.toLowerCase().includes(needle)
  );
};

/** The agents in `subjects` that match what was typed (all of them when
 * nothing is), by subject, name or shortname; `get` gives a loaded one. */
export const filterAgents = (
  subjects: string[],
  query: string,
  get: (subject: string) => Resource | undefined,
): string[] => {
  const needle = query.trim().toLowerCase();

  return needle
    ? subjects.filter(s => agentMatchesQuery(s, get(s), needle))
    : subjects;
};

/**
 * The drive's members (its direct read and write rights) that match what was
 * typed, other than `me`: the people an `@` in a document offers first. An
 * agent's own data is not in the drive, so the drive-scoped search never
 * finds them. Nothing before anything is typed, like the chat composer.
 */
export const findDriveMembers = async (
  store: Store,
  drive: string,
  query: string,
  me?: string,
): Promise<Resource[]> => {
  if (!query.trim()) return [];

  const driveResource = await store.getResource(drive);
  const list = (prop: string) =>
    (driveResource.get(prop) as string[] | undefined) ?? [];
  const subjects = agentChoices(
    undefined,
    list(core.properties.write),
    list(core.properties.read),
  ).filter(subject => !me || !sameAgent(subject, me));
  const loaded = await Promise.all(subjects.map(s => store.getResource(s)));
  const get = (s: string) => loaded[subjects.indexOf(s)];

  return filterAgents(subjects, query, get)
    .map(get)
    .filter(r => !r.error);
};

export interface RankedMention {
  resource: Resource;
  isPerson: boolean;
}

/** Whether a resource is someone to mention: an agent. */
const isPerson = (r: Resource): boolean =>
  isAgentSubject(r.subject) || r.hasClasses(core.classes.agent);

/**
 * The `@` suggestions in the order they are offered: people first (drive
 * members, then agents a search found), then everything else, each subject
 * once. Search hits arrive later than members; appending them never moves a
 * person that is already listed.
 */
export const rankMentions = (
  members: Resource[],
  found: Resource[],
): RankedMention[] => {
  const seen = new Set<string>();
  const people: RankedMention[] = [];
  const rest: RankedMention[] = [];

  for (const resource of [...members, ...found]) {
    if (seen.has(resource.subject)) continue;
    seen.add(resource.subject);
    const person = members.includes(resource) || isPerson(resource);
    (person ? people : rest).push({ resource, isPerson: person });
  }

  return [...people, ...rest];
};
