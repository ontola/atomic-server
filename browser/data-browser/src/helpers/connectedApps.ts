import {
  Datatype,
  dataBrowser,
  grantedPlaces,
  isNotEnrolledError,
  server,
  type GrantedPlace,
  type Resource,
  type Store,
} from '@tomic/react';

const APPS = dataBrowser.properties.resources;
/** JSON: per Agent subject, the places it was given and the server of each. */
const GRANTS = server.properties.grants;

type GrantRecord = Record<string, Record<string, string>>;

export interface ConnectedApp {
  subject: string;
  /** Where it was given access. Empty for one connected before this was kept. */
  places: GrantedPlace[];
}

/**
 * Which apps the person connected, and which keys they made (`createKey`), kept
 * as a list of Agent subjects on their private drive so account settings can
 * list them. Next to it is where each was given access, so that Revoke knows
 * which servers to ask. What an app may do there is not kept: the ACLs on the
 * shared resources are the record (see `grantsTo` in @tomic/lib).
 */
export async function listConnectedApps(
  store: Store,
  home: string,
): Promise<ConnectedApp[]> {
  const drive = await loadHome(store, home);
  const apps = (drive.get(APPS) as string[] | undefined) ?? [];
  const record = readRecord(drive);

  return apps.map(subject => ({
    subject,
    places: Object.entries(record[subject] ?? {}).map(([place, origin]) => ({
      subject: place,
      server: origin,
    })),
  }));
}

/** Throws when it did not load: an empty copy would read as "no apps", and
 * saving over it would drop what the others were given. */
async function loadHome(store: Store, home: string): Promise<Resource> {
  const drive = await store.getResource(home);
  if (drive.error) throw drive.error;

  return drive;
}

const readRecord = (drive: Resource): GrantRecord =>
  (drive.get(GRANTS) as GrantRecord | undefined) ?? {};

const writeRecord = (drive: Resource, record: GrantRecord) =>
  drive.set(GRANTS, record, false, Datatype.JSON);

/** What a row shows for an app or key whose name is not known (yet). */
export function unnamedAppLabel(agent: string): string {
  return `App ${agent.slice(-8)}`;
}

/** Put `agent` in the list with the `places` it was just given, next to any it
 * had. Throws unless the list was saved. */
export async function addConnectedApp(
  store: Store,
  home: string,
  agent: string,
  places: string[],
): Promise<void> {
  const drive = await loadHome(store, home);
  const record = readRecord(drive);
  const added = grantedPlaces(store, places).map(p => [p.subject, p.server]);

  drive.push(APPS, [agent], true);
  await writeRecord(drive, {
    ...record,
    [agent]: { ...record[agent], ...Object.fromEntries(added) },
  });
  await drive.save();
}

/**
 * The grants themselves work without the list entry. A node that has
 * not enrolled the home drive for sync refuses the save, which must not stop
 * the connection. Any other failure still throws.
 */
export async function rememberConnectedApp(
  store: Store,
  home: string,
  agent: string,
  places: string[],
): Promise<void> {
  try {
    await addConnectedApp(store, home, agent, places);
  } catch (e) {
    if (!isNotEnrolledError(e)) {
      throw e;
    }
  }
}

export async function forgetConnectedApp(
  store: Store,
  home: string,
  agent: string,
): Promise<void> {
  const drive = await loadHome(store, home);
  const apps = (drive.get(APPS) as string[] | undefined) ?? [];
  await drive.set(
    APPS,
    apps.filter(subject => subject !== agent),
  );
  const { [agent]: forgotten, ...record } = readRecord(drive);
  if (forgotten) await writeRecord(drive, record);
  await drive.save();
}
