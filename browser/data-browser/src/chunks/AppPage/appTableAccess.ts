import {
  appIdentityOf,
  core,
  dataBrowser,
  reissueAppKey,
  server,
  type Store,
} from '@tomic/react';
import { sameAgentKey } from '@helpers/verifyAgentSecret';
import { canViewAccess, namesAgent } from '@helpers/extensions/viewPolicy';
import { runViewQuery } from '@helpers/extensions/viewQuery';
import { appAgentOf } from './appAgent';
import { giveMissingAppKey } from './missingAppKey';

interface AppRef {
  drive: string;
  app: string;
}

/**
 * The agent that stands for an app in the rights of a table. In a drive no
 * server hosts nobody holds a drive app's key, and the person signs its writes;
 * there it is the agent the app was given when it was made.
 */
export async function tableAgentOf(
  store: Store,
  ref: AppRef & { evenInactive?: boolean },
): Promise<string | undefined> {
  const onDevice =
    !store.noServer &&
    store.isUnhostedDrive(ref.drive) &&
    !(await store.getResource(ref.app)).hasClasses(server.classes.installation);

  return onDevice ? appIdentityOf(store, ref) : appAgentOf(store, ref);
}

/** The same, and gives the app an agent when it has none yet. */
async function ensureTableAgent(store: Store, ref: AppRef): Promise<string> {
  const found = await tableAgentOf(store, ref).catch(async e => {
    // Made before a server hosted the drive.
    if (!(await giveMissingAppKey(store, ref).catch(() => false))) throw e;

    return appAgentOf(store, ref);
  });
  const agent = found ?? (await reissueAppKey(store, ref))?.agent;
  if (!agent) throw new Error('This app has no identity of its own yet.');

  return agent;
}

/** The tables outside the app that a person lets it change. */
export async function tablesOfApp(
  store: Store,
  ref: AppRef,
): Promise<string[]> {
  const agent = await tableAgentOf(store, { ...ref, evenInactive: true });
  if (!agent) return [];

  const found = await runViewQuery(
    store,
    {
      property: core.properties.write,
      value: agent,
      filters: [],
      sortDesc: false,
      pageSize: 100,
    },
    ref.drive,
  );
  const tables: string[] = [];

  // The query can be behind: the rights on the table are what counts.
  for (const subject of found) {
    const resource = await store.getResource(subject).catch(() => undefined);
    if (
      resource?.hasClasses(dataBrowser.classes.table) &&
      namesAgent(resource.get(core.properties.write), agent)
    )
      tables.push(subject);
  }

  return tables;
}

/**
 * Lets an app write a table outside its own subtree, by naming the app's agent
 * in the table's `write` rights. Done when a person says yes to the app's
 * question (`tableQuestions.ts`), or adds the app as a tab on that table:
 * choosing the app as a way of working with the table's rows is the consent. Rights inherit, so the app may then write the table's rows,
 * and the ordinary rights walk (on the server, and in `isWithinApp` here)
 * decides that, not a list kept beside it.
 *
 * `app` may also be a packaged plugin's Installation, whose agent is made
 * when it is activated: Connect on a service card grants it the service's
 * resource the same way. Through such a grant the server lets the agent write
 * data, never the resource's rights or place.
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

  const agent = await ensureTableAgent(store, options);

  if (namesAgent(table.get(core.properties.write), agent)) return;

  table.push(core.properties.write, [agent], true);
  await table.save();
}

/**
 * Takes back what `grantAppTable` gave: the app's agent leaves the table's
 * `write` rights. Done when the person takes it back in the app's menu, or when
 * the last tab of that app is removed from the table.
 */
export async function revokeAppTable(
  store: Store,
  options: { drive: string; app: string; table: string },
): Promise<void> {
  const table = await store.getResource(options.table);

  if (table.error) throw table.error;

  const writers = table.get(core.properties.write);

  if (!Array.isArray(writers)) return;

  const agent = await tableAgentOf(store, { ...options, evenInactive: true });
  if (!agent) return;
  const kept = writers.filter(
    writer => !(typeof writer === 'string' && sameAgentKey(writer, agent)),
  );

  if (kept.length === writers.length) return;

  await table.set(core.properties.write, kept);
  await table.save();
}
