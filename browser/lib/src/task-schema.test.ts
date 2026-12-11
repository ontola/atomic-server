import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { isResourceDone, taskSchema } from './task-schema.js';
import { Resource } from './resource.js';
import { Store } from './store.js';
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

  it('is done with completed-at, or with a legacy Done status', () => {
    expect(isResourceDone(undefined, undefined)).toBe(false);
    expect(isResourceDone(undefined, [Todo])).toBe(false);
    expect(isResourceDone(1765000000000, undefined)).toBe(true);
    expect(isResourceDone(1765000000000, [Todo])).toBe(true);
    expect(isResourceDone(undefined, [Done])).toBe(true);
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
