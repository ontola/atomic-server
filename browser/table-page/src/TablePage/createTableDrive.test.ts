import { expect, it, vi } from 'vitest';
import {
  Agent,
  core,
  enableLoro,
  JSCryptoProvider,
  server,
  Store,
} from '@tomic/react';
import type { ClientDbWorker } from '@tomic/lib';
import type { TableSpec } from './createTableFromSpec.js';

vi.mock('@tomic/resource-ui/components/Tag/tagColours', () => ({
  tagColours: ['blue', 'red', 'green'],
}));

const { buildTableFromSpec } = await import('./createTableFromSpec.js');

const DRIVE_PROP = 'https://atomicdata.dev/properties/drive';
const DRIVE = 'atomic:shared-drive';
const ONTOLOGY = 'atomic:ontology';

const stored: Record<string, Record<string, unknown>> = {
  [DRIVE]: {
    [core.properties.isA]: [server.classes.drive],
    [server.properties.defaultOntology]: ONTOLOGY,
  },
  [ONTOLOGY]: {
    [core.properties.isA]: [core.classes.ontology],
    [core.properties.parent]: DRIVE,
    [DRIVE_PROP]: DRIVE,
  },
};

/** The row class and option tags travel with the table only when they name the
 * same drive: another device files them by that. */
it('puts the row class and the options in the drive of the table', async () => {
  await enableLoro();
  const { privateKey, publicKey } = await Agent.generateKeyPair();
  const store = new Store({ serverUrl: 'https://example.com', connect: false });
  store.setAgent(
    new Agent(new JSCryptoProvider(privateKey), `atomic:agent:${publicKey}`),
  );
  store.setDrive(DRIVE);
  store.registerUnhostedDrive(DRIVE);
  store.setClientDb({
    isReady: true,
    isInitialized: true,
    waitForInit: async () => {},
    getResourcesWithSnapshots: async (subjects: string[]) =>
      subjects.map(subject => ({
        jsonAd: stored[subject]
          ? JSON.stringify({ '@id': subject, ...stored[subject] })
          : null,
        snapshot: null,
      })),
    putResourceWithSnapshot: async () => {},
    putLoroSnapshot: async () => {},
  } as unknown as ClientDbWorker);
  vi.spyOn(store, 'getProperty').mockRejectedValue(new Error('not needed'));
  store.injectFetch(async () => {
    throw new Error('no network');
  });

  const spec: TableSpec = {
    name: 'Groceries',
    rowName: 'Item',
    columns: [{ name: 'Shop', type: 'select', options: ['Market', 'Baker'] }],
  };
  const made = await buildTableFromSpec(store, spec, {
    parent: DRIVE,
    driveSubject: DRIVE,
    addToOntology: async () => {},
  });
  const subjects = [
    made.tableSubject,
    made.classSubject,
    ...Object.values(made.tags['Shop']),
  ];
  expect(subjects).toHaveLength(4);
  expect(
    subjects.map(s => store.getResourceLoading(s).get(DRIVE_PROP)),
  ).toEqual(subjects.map(() => DRIVE));
});
