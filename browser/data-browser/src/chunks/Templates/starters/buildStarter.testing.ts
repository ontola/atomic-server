// @wc-ignore-file
import {
  Agent,
  CollectionBuilder,
  core,
  dataBrowser,
  JSCryptoProvider,
  Store,
  type JSONValue,
  type Resource,
} from '@tomic/react';
import {
  parseBlockAggregate,
  parseBlockChartSpec,
} from '@tomic/table-page/DashboardPage/dashboardBlocks';
import { toBlockAggregation } from '@tomic/table-page/DashboardPage/useBlockAggregate';
import { parseDerivedColumnSpecs } from '@tomic/table-page/TablePage/derivedColumns';
import type { TableFilter } from '@tomic/table-page/TablePage/tableFiltering';
import { compileViewPredicates } from '@tomic/table-page/TablePage/viewQuery';
import { resolve } from 'node:path';
import { NodeClientDb } from '../../../../../lib/src/client-db.node';
import { bootstrap } from '../../../bootstrap';
import { instantiateTemplate } from '../instantiate';
import { planTemplate, type TemplateDefinition } from '../model';

type ClientDb = NonNullable<Parameters<Store['setClientDb']>[0]>;

/** A real store with a device-only drive; in memory unless given a database. */
export async function deviceDrive(db?: ClientDb) {
  const store = new Store({
    serverUrl: 'https://example.com',
    connect: false,
    inMemory: !db,
  });
  if (db) store.setClientDb(db);
  bootstrap(store);
  store.injectFetch(async input => {
    throw new Error(`Unexpected request: ${input}`);
  });
  const keys = await Agent.generateKeyPair();
  store.setAgent(
    new Agent(
      new JSCryptoProvider(keys.privateKey),
      `did:ad:agent:${keys.publicKey}`,
    ),
  );
  const drive = (await store.createDrive('Test drive', { unhosted: true }))
    .subject;

  return { store, drive };
}

/** Fills a device-only drive with a starter. */
export async function buildStarter(starter: TemplateDefinition, db?: ClientDb) {
  const { store, drive } = await deviceDrive(db);
  if (db) await store.setDrive(drive);
  const made = await instantiateTemplate(store, planTemplate(starter), {
    drive,
    parent: drive,
  });

  return { store, drive, ...made };
}

export type BuiltStarter = Awaited<ReturnType<typeof buildStarter>>;

/**
 * The same on the real local database, so queries and totals are answered as
 * they are in the browser. Slower, so only for tests that ask for those.
 */
export async function buildOnDatabase(starter: TemplateDefinition) {
  const db = new NodeClientDb({
    wasmPath: resolve(__dirname, '../../../../public/wasm/atomic_wasm_bg.wasm'),
  });
  await db.init('https://example.com');

  return buildStarter(starter, db as unknown as ClientDb);
}

/** The number a dashboard block shows, or its bars by bucket. */
export async function blockValue(
  store: Store,
  dashboard: string,
  title: string,
): Promise<number | null | Record<string, number | null>> {
  const { dashboardBlocks, blockSource, blockView } = dataBrowser.properties;
  const blocks = await Promise.all(
    (await store.getResource(dashboard))
      .getSubjects(dashboardBlocks)
      .map(subject => store.getResource(subject)),
  );
  const block = blocks.find(b => b.title === title);
  if (!block) throw new Error(`No block "${title}"`);

  const read = (from: Resource | undefined, property: string) =>
    from?.get(property) as JSONValue | undefined;
  const table = await store.getResource(block.get(blockSource) as string);
  const viewSubject = block.get(blockView) as string | undefined;
  const view = viewSubject ? await store.getResource(viewSubject) : undefined;
  const derivedColumns = parseDerivedColumnSpecs(
    read(view, dataBrowser.properties.viewDerivedColumns),
  );
  const { filters, expressionFilters, now } = compileViewPredicates(
    table.get(core.properties.classtype) as string,
    (read(view, dataBrowser.properties.viewFilters) ??
      []) as unknown as TableFilter[],
    derivedColumns,
    undefined,
    store.getAgent()?.subject,
  );
  const chart = parseBlockChartSpec(
    block.get(dataBrowser.properties.blockChartSpec),
  );
  const collection = await new CollectionBuilder(store)
    .setProperty(core.properties.parent)
    .setValue(table.subject)
    .setFilters(filters)
    .setExpressionFilters(expressionFilters)
    .setPageSize(1)
    .setAggregation(
      toBlockAggregation(
        parseBlockAggregate(block.get(dataBrowser.properties.blockAggregate)),
        {
          property: core.properties.parent,
          value: table.subject,
          filters,
          expressionFilters,
          derivedColumns,
          now,
          ready: true,
          unavailable: false,
        },
        chart?.field
          ? {
              property: chart.field,
              granularity: chart.granularity ?? 'exact',
            }
          : undefined,
      )!,
    )
    .buildAndFetch();
  const [outcome] = collection.aggregates;

  return chart
    ? Object.fromEntries(
        (outcome.groups ?? []).map(group => [group.key, group.value ?? null]),
      )
    : (outcome.value ?? null);
}
