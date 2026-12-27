import { createLocalFirstApp, dataBrowser, type Store } from '@tomic/lib';
import { createPlugin } from '@chunks/PluginRuns/runScript';
import { starterWebsite } from '@chunks/Website/starterWebsite';
import { createWebsite } from '@chunks/Website/websiteModel';
import { finishNewApp } from '@chunks/AppPage/appAgent';
import { STARTER_APP_SOURCE } from '@chunks/AppPage/starter';
import type { DriveCreation } from './creationCatalog';

/** Creates the complete starter, including any drive-local schema it needs. */
export async function createDriveResource(
  kind: DriveCreation,
  store: Store,
  drive: string,
  parent: string,
): Promise<string> {
  switch (kind) {
    case 'plugin-script':
      return createPlugin(store, { parent, drive });

    case 'website-project': {
      const resource = await store.getResource(parent);
      const document = resource.hasClasses(dataBrowser.classes.documentV2)
        ? parent
        : undefined;
      const website = await createWebsite(
        store,
        drive,
        starterWebsite(document ? resource.title : 'My website', document),
      );

      return website.subject;
    }

    case 'app': {
      const created = await createLocalFirstApp(store, {
        drive,
        name: 'New app',
        emoji: '🧩',
        source: STARTER_APP_SOURCE,
      });

      await finishNewApp(store, drive, created);

      return created.app;
    }
  }
}
