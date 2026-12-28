import {
  appIdentityOf,
  core,
  dataBrowser,
  isNotFound,
  isUnauthorized,
  reissueAppKey,
  server,
  type Resource,
  type Store,
} from '@tomic/react';
import { driveHasServer } from '@helpers/driveData';
import { saveValues } from '@tomic/resource-ui/helpers/saveValues';
import { sameAgentKey } from '@helpers/verifyAgentSecret';
import { canViewAccess, namesAgent } from '@helpers/extensions/viewPolicy';
import { runViewQuery } from '@helpers/extensions/viewQuery';
import { appAgentOf, NoAppAgentError } from './appAgent';
import { appKeyState } from './appKeyHandover';
import { giveMissingAppKey } from './missingAppKey';

interface AppRef {
  drive: string;
  app: string;
}

/** Whether the person signs what an app writes: no node holds its key. */
export const isOnDevice = (store: Store, drive: string): boolean =>
  !store.noServer && store.isUnhostedDrive(drive);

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
    isOnDevice(store, ref.drive) &&
    !(await store.getResource(ref.app)).hasClasses(server.classes.installation);

  return onDevice ? appIdentityOf(store, ref) : appAgentOf(store, ref);
}

/** The same, and gives the app an agent when it has none yet. */
async function ensureTableAgent(store: Store, ref: AppRef): Promise<string> {
  const found = await tableAgentOf(store, ref).catch(async e => {
    // Made before a server hosted the drive.
    if (!(await giveMissingAppKey(store, ref).catch(() => false))) {
      const state = await appKeyState(store, ref).catch(() => undefined);
      throw state?.refusal ? new Error(state.refusal) : e;
    }

    return appAgentOf(store, ref);
  });
  const agent = found ?? (await reissueAppKey(store, ref))?.agent;
  if (!agent) throw new Error('This app has no identity of its own yet.');

  return agent;
}

/** The agent to take rights back from: of a paused app too, and when the server
 *  has no agent for it, the one the app was made with. */
const agentWithRights = (store: Store, ref: AppRef) =>
  tableAgentOf(store, { ...ref, evenInactive: true }).catch(e => {
    if (e instanceof NoAppAgentError) return appIdentityOf(store, ref);
    throw e;
  });

const isGone = (error: Error) => isNotFound(error) || isUnauthorized(error);

/** The tables outside the app that a person lets it change. */
export async function tablesOfApp(
  store: Store,
  ref: AppRef,
): Promise<string[]> {
  const agent = await agentWithRights(store, ref);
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
    const resource = await store.getResource(subject);
    // Deleted, or shared with this person no more. Anything else is no answer.
    if (resource.error && !isGone(resource.error)) throw resource.error;
    if (
      resource.hasClasses(dataBrowser.classes.table) &&
      namesAgent(resource.get(core.properties.write), agent)
    )
      tables.push(subject);
  }

  return tables;
}

/**
 * The table, with the rights its server has for it. The copy on this device can
 * lack them right after a page load: the server itself adds the creator to
 * `write`. A list built on such a copy and the server's own exclude each other,
 * and one of the two is then lost without an error.
 */
async function tableWithRights(
  store: Store,
  { drive, table }: { drive: string; table: string },
): Promise<Resource> {
  const resource =
    driveHasServer(store, drive) && !store.wasReadFromServer(table)
      ? await store.fetchResourceFromServer(table)
      : await store.getResource(table);

  if (resource.error) throw resource.error;

  return resource;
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
  const table = await tableWithRights(store, options);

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

  await saveValues(store, table, {
    [core.properties.write]: [
      ...table.getSubjects(core.properties.write),
      agent,
    ],
  });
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
  const table = await tableWithRights(store, options);

  const writers = table.get(core.properties.write);

  if (!Array.isArray(writers)) return;

  const agent = await agentWithRights(store, options);
  if (!agent)
    throw new Error(
      'Atomic cannot tell which agent this app uses, so its access was not taken back. Remove it from the sharing settings of the table.',
    );
  const kept = writers.filter(
    writer => !(typeof writer === 'string' && sameAgentKey(writer, agent)),
  );

  if (kept.length === writers.length) return;

  await saveValues(store, table, { [core.properties.write]: kept });
}
