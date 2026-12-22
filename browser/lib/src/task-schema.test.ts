import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { isResourceDone, taskSchema, taskWorkflowOf } from './task-schema.js';
import { Resource } from './resource.js';
import { Store } from './store.js';
import { Datatype } from './datatypes.js';
import { LoroList } from 'loro-crdt';
it('ships each shared property and option with consistent embedded definitions', () => {
  const records = JSON.parse(
    readFileSync(
      new URL('../../../lib/defaults/tasks.json', import.meta.url),
      'utf8',
    ),
  ) as Array<Record<string, unknown>>;
  const byId = new Map(records.map(r => [r['@id'], r]));
  for (const id of [
    ...Object.values(taskSchema.properties),
    ...Object.values(taskSchema.tags),
    ...Object.values(taskSchema.intervals),
  ])
    expect(byId.has(id)).toBe(true);
  expect(
    byId.get(taskSchema.properties.status)?.[
      'https://atomicdata.dev/properties/allowsOnly'
    ],
  ).toEqual(Object.values(taskSchema.tags));
  expect(
    byId.get(taskSchema.properties.body)?.[
      'https://atomicdata.dev/properties/datatype'
    ],
  ).toBe('https://atomicdata.dev/datatypes/markdown');
  const repeat = byId.get(taskSchema.properties.repeat);
  expect(repeat?.['https://atomicdata.dev/properties/max']).toBe(1);
  expect(repeat?.['https://atomicdata.dev/properties/allowsOnly']).toEqual(
    Object.values(taskSchema.intervals),
  );
  const assignees = byId.get(taskSchema.properties.assignees);
  expect(assignees?.['https://atomicdata.dev/properties/datatype']).toBe(
    'https://atomicdata.dev/datatypes/resourceArray',
  );
  expect(assignees?.['https://atomicdata.dev/properties/classtype']).toBe(
    'https://atomicdata.dev/classes/Agent',
  );
  expect(
    byId.get(taskSchema.properties.completedAt)?.[
      'https://atomicdata.dev/properties/datatype'
    ],
  ).toBe('https://atomicdata.dev/datatypes/timestamp');
});

describe('done', () => {
  const { status, completedAt } = taskSchema.properties;
  const { Todo, Done } = taskSchema.tags;

  function row() {
    const store = new Store({ serverUrl: 'https://example.com' });
    store.injectFetch(async () => {
      throw new Error('Unexpected network access');
    });
    const resource = new Resource('https://example.com/row');
    resource.setStore(store);

    return resource;
  }

  it('lets the status decide, and completed-at only without one', () => {
    expect(isResourceDone(undefined, undefined)).toBe(false);
    expect(isResourceDone(undefined, [Todo])).toBe(false);
    expect(isResourceDone(undefined, [Done])).toBe(true);
    expect(isResourceDone(1765000000000, undefined)).toBe(true);
    expect(isResourceDone(1765000000000, [])).toBe(true);
    // A stale stamp next to a reopened status (an old client, say).
    expect(isResourceDone(1765000000000, [Todo])).toBe(false);
  });

  it('a stamp another writer left behind does not keep a reopened task done', async () => {
    const a = row();
    await a.set(status, [Done], false);
    const b = row();
    b.getLoroDoc()!.import(a.getLoroDoc()!.export({ mode: 'snapshot' }));

    // B reopens it without touching completed-at, as a client from before
    // that property (or a concurrent edit that keeps A's stamp) would.
    const list = b
      .getLoroDoc()!
      .getMap('properties')
      .setContainer(status, new LoroList());
    list.insert(0, Todo);
    b.getLoroDoc()!.commit();
    const merged = b.getLoroDoc()!.getMap('properties').toJSON();

    expect(merged[status]).toEqual([Todo]);
    expect(merged[completedAt]).toBeTypeOf('number');
    expect(isResourceDone(merged[completedAt], merged[status])).toBe(false);
  });

  it('removing the status, by any route, clears the stamp', async () => {
    const resource = row();
    await resource.set(status, [Done], false);
    // Callers that remove instead of set (a frame patch with null, paste).
    resource.remove(status);
    expect(resource.get(completedAt)).toBeUndefined();
    expect(
      isResourceDone(resource.get(completedAt), resource.get(status)),
    ).toBe(false);
  });

  it('does not stamp when validation rejects the status', async () => {
    const resource = row();
    await expect(
      resource.set(status, 5 as never, true, Datatype.RESOURCEARRAY),
    ).rejects.toThrow();
    expect(resource.get(completedAt)).toBeUndefined();
  });

  it('setting status to Done stamps completed-at, once', async () => {
    const resource = row();
    await resource.set(status, [Done], false);
    const stamped = resource.get(completedAt);
    expect(typeof stamped).toBe('number');

    await resource.set(status, [Done], false);
    expect(resource.get(completedAt)).toBe(stamped);
  });

  it('moving away from Done, or clearing the status, removes it', async () => {
    const resource = row();
    await resource.set(status, [Done], false);
    await resource.set(status, [Todo], false);
    expect(resource.get(completedAt)).toBeUndefined();

    await resource.set(status, [Done], false);
    await resource.set(status, undefined);
    expect(resource.get(completedAt)).toBeUndefined();
  });

  it('other properties leave it alone', async () => {
    const resource = row();
    await resource.set(completedAt, 5, false);
    await resource.set(taskSchema.properties.body, 'Text', false);
    expect(resource.get(completedAt)).toBe(5);
  });
});

describe('taskWorkflowOf', () => {
  const { statusProperty, todoStatus, doingStatus, doneStatus } =
    taskSchema.properties;

  async function table(values: Record<string, string>) {
    const store = new Store({ serverUrl: 'https://example.com' });
    const resource = new Resource('https://example.com/table');
    resource.setStore(store);

    for (const [prop, value] of Object.entries(values))
      await resource.set(prop, value, false);

    return resource;
  }

  const roles = {
    [todoStatus]: 'https://example.com/queued',
    [doingStatus]: 'https://example.com/building',
    [doneStatus]: 'https://example.com/shipped',
  };

  it('reads the four typed properties, and nothing until all are set', async () => {
    expect(
      taskWorkflowOf(
        await table({
          [statusProperty]: 'https://example.com/stage',
          ...roles,
        }),
      ),
    ).toEqual({
      status: 'https://example.com/stage',
      todo: 'https://example.com/queued',
      doing: 'https://example.com/building',
      done: 'https://example.com/shipped',
    });
    expect(
      taskWorkflowOf(
        await table({ [statusProperty]: 'https://example.com/stage' }),
      ),
    ).toBeUndefined();
  });

  it('refuses to remap the canonical status', async () => {
    const mapped = await table({
      [statusProperty]: taskSchema.properties.status,
      ...roles,
    });
    expect(() => taskWorkflowOf(mapped)).toThrow(/keeps its own/);
  });
});
