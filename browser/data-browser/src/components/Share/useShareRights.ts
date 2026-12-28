import {
  APPEND_RIGHT,
  core,
  sameAgent,
  useArray,
  type Resource,
} from '@tomic/react';
import type { MergedRight } from '../../routes/Share/useRights';
import type { AccessRole, ShareRole } from './RoleSelect';

export interface DirectRight {
  agentSubject: string;
  role: AccessRole;
}

async function saveRights(
  resource: Resource,
  writers: string[],
  readers: string[],
  appenders: string[],
) {
  await resource.set(core.properties.read, readers);

  // Few resources have `append`, and some have no `write`: do not add an empty
  // one. Both lists only ever get longer or shorter here, by one or more.
  for (const [property, agents] of [
    [core.properties.write, writers],
    [APPEND_RIGHT, appenders],
  ] as const) {
    if (agents.length !== resource.getSubjects(property).length) {
      await resource.set(property, agents);
    }
  }

  await resource.save();
}

/** Grant all recipients in one edit. Only the explicit role menu may
 * downgrade a writer, and pasting an alias must not create another row. */
export async function grantShareAccess(
  resource: Resource,
  agents: string[],
  role: ShareRole,
  me: string | undefined,
  inherited: MergedRight[],
): Promise<boolean> {
  await resource.loadRights();
  const writers = resource.getSubjects(core.properties.write);
  const readers = resource.getSubjects(core.properties.read);
  let appenders = resource.getSubjects(APPEND_RIGHT);
  let changed = false;

  for (const agent of agents) {
    const matches = (id: string) => sameAgent(id, agent);
    if (me && matches(me)) continue;
    if (writers.some(matches)) continue;
    if (
      inherited.some(
        right =>
          matches(right.agentSubject) &&
          (right.write || (role === 'read' && right.read)),
      )
    )
      continue;

    const reader = readers.find(matches);
    if (reader && role === 'read') continue;

    // Keep an existing reader's spelling when promoting them to writer.
    if (!reader) readers.push(agent);

    if (role === 'write') {
      writers.push(reader ?? agent);
      // `write` includes adding. Left in place, `append` would outlive it.
      appenders = appenders.filter(id => !matches(id));
    }

    changed = true;
  }

  if (changed) await saveRights(resource, writers, readers, appenders);

  return changed;
}

/** Give one agent exactly this role, dropping whatever else it had here. */
export async function setShareRole(
  resource: Resource,
  agent: string,
  role: AccessRole | 'remove',
): Promise<void> {
  await resource.loadRights();

  const without = (property: string) =>
    resource.getSubjects(property).filter(id => !sameAgent(id, agent));

  const writers = without(core.properties.write);
  const readers = without(core.properties.read);
  const appenders = without(APPEND_RIGHT);

  if (role === 'write') writers.push(agent);
  if (role === 'append') appenders.push(agent);
  // Everyone with a role is listed as a reader too, so no server has to infer
  // read access from the other rights.
  if (role !== 'remove') readers.push(agent);

  await saveRights(resource, writers, readers, appenders);
}

/**
 * The read, add and write rights set directly on `resource`, one entry per agent,
 * and a setter that saves right away. The Share dialog has no Save button:
 * every change there is a single, deliberate pick from a menu.
 */
export function useShareRights(
  resource: Resource,
): [
  rights: DirectRight[],
  setRole: (agent: string, role: AccessRole | 'remove') => Promise<void>,
] {
  const valueOpts = { commit: false };
  const [writers] = useArray(resource, core.properties.write, valueOpts);
  const [readers] = useArray(resource, core.properties.read, valueOpts);
  const [appenders] = useArray(resource, APPEND_RIGHT, valueOpts);

  const rights: DirectRight[] = [];

  for (const agent of new Set([...writers, ...appenders, ...readers])) {
    rights.push({
      agentSubject: agent,
      role: writers.includes(agent)
        ? 'write'
        : appenders.includes(agent)
          ? 'append'
          : 'read',
    });
  }

  const setRole = (agent: string, role: AccessRole | 'remove') =>
    setShareRole(resource, agent, role);

  return [rights, setRole];
}
