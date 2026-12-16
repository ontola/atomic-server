import { core, sameAgent, useArray, type Resource } from '@tomic/react';
import type { MergedRight } from '../../routes/Share/useRights';
import type { ShareRole } from './RoleSelect';

export interface DirectRight {
  agentSubject: string;
  role: ShareRole;
}

async function saveRights(
  resource: Resource,
  writers: string[],
  readers: string[],
) {
  await resource.set(core.properties.write, writers);
  await resource.set(core.properties.read, readers);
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
  const writers = resource.getSubjects(core.properties.write);
  const readers = resource.getSubjects(core.properties.read);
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
    if (role === 'write') writers.push(reader ?? agent);
    changed = true;
  }

  if (changed) await saveRights(resource, writers, readers);

  return changed;
}

/**
 * The read and write rights set directly on `resource`, one entry per agent,
 * and a setter that saves right away. The Share dialog has no Save button:
 * every change there is a single, deliberate pick from a menu.
 */
export function useShareRights(
  resource: Resource,
): [
  rights: DirectRight[],
  setRole: (agent: string, role: ShareRole | 'remove') => Promise<void>,
] {
  const valueOpts = { commit: false };
  const [writers] = useArray(resource, core.properties.write, valueOpts);
  const [readers] = useArray(resource, core.properties.read, valueOpts);

  const rights: DirectRight[] = [];

  for (const agent of new Set([...writers, ...readers])) {
    rights.push({
      agentSubject: agent,
      role: writers.includes(agent) ? 'write' : 'read',
    });
  }

  const setRole = async (agent: string, role: ShareRole | 'remove') => {
    const nextWriters = writers.filter(a => a !== agent);
    const nextReaders = readers.filter(a => a !== agent);

    if (role === 'write') {
      nextWriters.push(agent);
    }

    // Writers are listed as readers too, so no server has to infer read
    // access from write access.
    if (role !== 'remove') {
      nextReaders.push(agent);
    }

    await saveRights(resource, nextWriters, nextReaders);
  };

  return [rights, setRole];
}
