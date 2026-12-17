import { core, type Store } from '@tomic/react';
import { sameAgentKey } from '@helpers/verifyAgentSecret';
import { canViewAccess } from '@helpers/extensions/viewPolicy';
import { appAgentOf } from './appAgent';

/**
 * Lets an app write a table outside its own subtree, by naming the app's agent
 * in the table's `write` rights. Done when a person adds the app as a tab on
 * that table: choosing the app as a way of working with the table's rows is
 * the consent. Rights inherit, so the app may then write the table's rows,
 * and the ordinary rights walk (on the server, and in `isWithinApp` here)
 * decides that, not a list kept beside it.
 *
 * Does nothing when the app's subtree already holds the table, or the table
 * already names the agent.
 */
export async function grantAppTable(
  store: Store,
  options: { drive: string; app: string; table: string },
): Promise<void> {
  const table = await store.getResource(options.table);

  if (table.error) throw table.error;
  if (
    await canViewAccess(
      store,
      options.table,
      { kind: 'app', root: options.app },
      'write',
    )
  )
    return;

  const agent = await appAgentOf(store, options);

  if (namesAgent(table.get(core.properties.write), agent)) return;

  table.push(core.properties.write, [agent], true);
  await table.save();
}

/**
 * Takes back what `grantAppTable` gave: the app's agent leaves the table's
 * `write` rights. Done when the last tab of that app is removed from the table.
 */
export async function revokeAppTable(
  store: Store,
  options: { drive: string; app: string; table: string },
): Promise<void> {
  const table = await store.getResource(options.table);

  if (table.error) throw table.error;

  const writers = table.get(core.properties.write);

  if (!Array.isArray(writers)) return;

  const agent = await appAgentOf(store, options);
  const kept = writers.filter(
    writer => !(typeof writer === 'string' && sameAgentKey(writer, agent)),
  );

  if (kept.length === writers.length) return;

  await table.set(core.properties.write, kept);
  await table.save();
}

/** Whether `writers` (a `write` value) names `agent`, in either spelling. */
export function namesAgent(writers: unknown, agent: string): boolean {
  return (
    Array.isArray(writers) &&
    writers.some(
      writer => typeof writer === 'string' && sameAgentKey(writer, agent),
    )
  );
}
