// @wc-ignore-file
import {
  core,
  readConnectionSubjects,
  readInstalledCatalogApps,
  type Store,
} from '@tomic/react';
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
  const subjects = await readConnectionSubjects(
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

/** The drive's Installation of the catalog entry `catalogId`, if any. */
export async function findInstallation(
  store: Store,
  drive: string,
  catalogId: string,
): Promise<string | undefined> {
  const installed = await readInstalledCatalogApps(store, drive, property =>
    readConnectionSubjects(store, drive, property),
  );

  return installed.find(i => i.kind === 'plugin' && i.id === catalogId)
    ?.subject;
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
