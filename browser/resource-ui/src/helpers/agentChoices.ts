import {
  core,
  dataBrowser,
  Datatype,
  sameAgent,
  urls,
  type Resource,
} from '@tomic/react';

/**
 * Who an Agent picker offers before anyone types: you first, then everyone the
 * drive names in its rights. The public agent is a rights marker, not someone
 * to assign work to. One agent can be named in two spellings (`atomic:agent:`
 * and the older `did:ad:agent:`); it is offered once.
 */
export function agentChoices(
  me: string | undefined,
  writers: readonly string[],
  readers: readonly string[],
): string[] {
  const out: string[] = [];

  for (const subject of [...(me ? [me] : []), ...writers, ...readers]) {
    if (subject === urls.instances.publicAgent) continue;
    if (out.some(seen => sameAgent(seen, subject))) continue;
    out.push(subject);
  }

  return out;
}

/**
 * Whether an agent is an identity issued for an app (or another key a person
 * minted), not a person. `issueAccessAgent` records the resources it was
 * granted on the agent itself; a person's own agent never carries that list.
 */
export function isIssuedAgent(resource: Resource | undefined): boolean {
  const targets = resource?.get(dataBrowser.properties.resources);

  return Array.isArray(targets) && targets.length > 0;
}

/**
 * The order an Agent picker lists its options in: the drive's people (you
 * first, see `agentChoices`), then other agents search found, then app
 * identities. Each agent once, whatever spelling search returned it in.
 */
export function orderAgentOptions(
  members: readonly string[],
  results: readonly string[],
  resources: ReadonlyMap<string, Resource | undefined>,
): string[] {
  const people: string[] = [];
  const apps: string[] = [];

  for (const subject of [...members, ...results]) {
    if ([...people, ...apps].some(seen => sameAgent(seen, subject))) continue;

    (isIssuedAgent(resources.get(subject)) ? apps : people).push(subject);
  }

  return [...people, ...apps];
}

/**
 * Agent-valued list properties that get an "Assign to me" action. Rights (`read`,
 * `write`) are Agent lists too, but are changed in the Share dialog: one click
 * should never grant yourself access.
 */
export function offersAssignMe(property: {
  subject: string;
  datatype?: string;
  classType?: string;
}): boolean {
  return (
    property.datatype === Datatype.RESOURCEARRAY &&
    property.classType === core.classes.agent &&
    property.subject !== core.properties.read &&
    property.subject !== core.properties.write
  );
}

/** Whether `me` is in the list, in either agent spelling. */
export function includesAgent(
  list: readonly string[] | undefined,
  me: string,
): boolean {
  return (list ?? []).some(subject => sameAgent(subject, me));
}
