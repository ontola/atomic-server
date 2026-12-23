// @wc-ignore-file
import {
  core,
  readInstalledCatalogApps,
  server,
  type Store,
} from '@tomic/react';
import { driveSubjectsWith } from '@helpers/driveData';
import { appAgentOf } from '@chunks/AppPage/appAgent';
import type { ProxyPlatform } from './proxyCatalog';

/**
 * A service's Connect button on the Apps page: one small resource per
 * integration-proxy service, in the drive root.
 *
 * The resource's class comes from the catalog entry that connects services
 * (`service-class`), so core never names it. The resource holds what the
 * proxy's app index says about the service: its id as `shortname`, its name
 * and description. The plugin's default view for that class takes over from
 * there (accounts, collections), and writes what goes under it as its
 * Installation's agent, which Connect puts on the resource's `write`.
 */

/** The drive's service resources of `serviceClass`, by proxy service id. */
export async function readConnectedServices(
  store: Store,
  drive: string,
  serviceClass: string,
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const subjects = await driveSubjectsWith(
    store,
    drive,
    core.properties.isA,
    serviceClass,
  );

  for (const subject of subjects) {
    const resource = await store.getResource(subject);
    const id = resource.get(core.properties.shortname);

    if (
      typeof id === 'string' &&
      !found.has(id) &&
      resource.get(core.properties.parent) === drive
    ) {
      found.set(id, subject);
    }
  }

  return found;
}

/**
 * The drive's Installation of the catalog entry `catalogId` that Connect can
 * use: an active one. A revoked or draft Installation doesn't count, so
 * Connect installs the plugin again. A paused one is returned as `paused`:
 * a service connected to it would do nothing until it is resumed.
 */
export async function findInstallation(
  store: Store,
  drive: string,
  catalogId: string,
): Promise<{ active: string } | { paused: string } | undefined> {
  const installed = await readInstalledCatalogApps(store, drive, property =>
    driveSubjectsWith(store, drive, property),
  );
  let paused: string | undefined;

  for (const { subject, kind, id } of installed) {
    if (kind !== 'plugin' || id !== catalogId) continue;

    // From the server: a local copy can lag behind a pause or revoke.
    const resource = store.isUnhostedDrive(drive)
      ? await store.getResource(subject)
      : await store.fetchResourceFromServer(subject, { noWebSocket: true });
    const status = resource.get(server.properties.installationStatus);

    if (status === 'active') return { active: subject };
    if (status === 'paused') paused = subject;
  }

  return paused ? { paused } : undefined;
}

/**
 * Makes the service's resource in the drive root, writable by the
 * Installation's agent. Returns its subject.
 */
export async function createServiceResource(
  store: Store,
  options: {
    drive: string;
    serviceClass: string;
    service: ProxyPlatform;
    installation: string;
  },
): Promise<string> {
  const { drive, serviceClass, service, installation } = options;
  const agent = await appAgentOf(store, { drive, app: installation });
  const resource = await store.newResource({
    parent: drive,
    isA: serviceClass,
    propVals: {
      [core.properties.name]: service.name,
      [core.properties.shortname]: service.id,
      ...(service.description
        ? { [core.properties.description]: service.description }
        : {}),
      [core.properties.write]: [agent],
    },
  });
  await resource.save();

  return resource.subject;
}
