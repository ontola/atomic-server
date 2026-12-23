/**
 * CSV export of a Table on a drive no server hosts (#1978): the real WASM
 * local database makes the file with the server's exporter
 * (`atomic_lib::export`), and nothing is asked of any server.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

import { Agent } from '../src/agent.js';
import { JSCryptoProvider } from '../src/CryptoProvider.js';
import { NodeClientDb } from '../src/client-db.node.js';
import type { ClientDbWorker } from '../src/client-db.js';
import { core } from '../src/ontologies/core.js';
import { dataBrowser } from '../src/ontologies/dataBrowser.js';
import { Store } from '../src/store.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const wasmPath = path.resolve(here, '../../../wasm/pkg/atomic_wasm_bg.wasm');

describe('CSV export on an unhosted drive', () => {
  it('makes the CSV of a Table in the local database', async () => {
    const keys = await Agent.generateKeyPair();
    const agent = new Agent(
      new JSCryptoProvider(keys.privateKey),
      `atomic:agent:${keys.publicKey}`,
    );
    const clientDb = new NodeClientDb({ wasmPath });
    await clientDb.init();
    const store = new Store({ agent, connect: false });
    store.setClientDb(clientDb as unknown as ClientDbWorker);
    const fetch = vi.fn(async (_url: RequestInfo | URL): Promise<Response> => {
      throw new Error('test: no network');
    });
    store.injectFetch(fetch);

    const drive = await store.createDrive('Coursework', { unhosted: true });
    const temperature = await store.newResource({
      parent: drive.subject,
      isA: core.classes.property,
      propVals: {
        [core.properties.shortname]: 'temperature',
        [core.properties.description]: 'Degrees Celsius',
        [core.properties.datatype]: 'https://atomicdata.dev/datatypes/float',
      },
    });
    await temperature.save();
    const measurement = await store.newResource({
      parent: drive.subject,
      isA: core.classes.class,
      propVals: {
        [core.properties.shortname]: 'measurement',
        [core.properties.description]: 'A measurement',
        [core.properties.recommends]: [temperature.subject],
      },
    });
    await measurement.save();
    const table = await store.newResource({
      parent: drive.subject,
      isA: dataBrowser.classes.table,
      propVals: {
        [core.properties.name]: 'Lab experiments',
        [core.properties.classtype]: measurement.subject,
      },
    });
    await table.save();
    const row = await store.newResource({
      parent: table.subject,
      isA: measurement.subject,
      propVals: {
        [core.properties.name]: 'Trial 1',
        [temperature.subject]: 22.5,
      },
    });
    await row.save();
    fetch.mockClear();

    expect(store.exportsCsvLocally(table.subject)).toBe(true);
    const { filename, csv } = await store.exportCsv(table.subject);

    expect(filename).toBe('Lab-experiments.csv');
    const [header, ...rows] = csv.split('\n');
    const columns = header.split(',');
    expect(columns.slice(0, 2)).toEqual(['subject', 'temperature']);
    // A row a browser wrote carries its Loro bytes and genesis signature as
    // propvals; they are not data.
    expect(columns).not.toContain('loro-update');
    expect(columns).not.toContain('genesis');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain('22.5');
    expect(rows[0]).toContain('Trial 1');
    expect(fetch).not.toHaveBeenCalled();

    clientDb.destroy();
  });
});
