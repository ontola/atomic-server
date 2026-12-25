import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  dueAfter,
  frequency,
  isResourceDone,
  localDateKey,
  periodEnd,
  taskSchema,
  taskWorkflowOf,
} from './task-schema.js';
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
  for (const json of [
    taskSchema.properties.routineLog,
    taskSchema.properties.invited,
  ])
    expect(byId.get(json)?.['https://atomicdata.dev/properties/datatype']).toBe(
      'https://atomicdata.dev/datatypes/json',
    );
  expect(
    byId.get('https://atomicdata.dev/task/v1')?.[
      'https://atomicdata.dev/properties/properties'
    ],
  ).toContain(taskSchema.properties.invited);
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
  const { status, completedAt, repeat } = taskSchema.properties;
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

  it('setting Done again in a new period of a repeating task stamps it anew', async () => {
    const resource = row();
    await resource.set(repeat, [taskSchema.intervals.daily], false);
    await resource.set(status, [Done], false);
    const today = resource.get(completedAt) as number;
    await resource.set(status, [Done], false);
    expect(resource.get(completedAt)).toBe(today);

    await resource.set(completedAt, 1, false);
    await resource.set(status, [Done], false);
    expect(resource.get(completedAt)).toBeGreaterThan(1);
  });

  it.each([
    ['removing it', (r: Resource) => r.remove(repeat)],
    ['an empty cell', (r: Resource) => r.set(repeat, [], false)],
  ])('ending a repetition by %s keeps an open task open', async (_, clear) => {
    const resource = row();
    await resource.set(repeat, [taskSchema.intervals.daily], false);
    await resource.set(status, [Done], false);
    await resource.set(completedAt, 1, false);
    await clear(resource);
    expect(resource.get(status)).toEqual([Todo]);
    expect(resource.get(completedAt)).toBeUndefined();

    // Without a status, the old check alone would mark it done.
    const chore = row();
    await chore.set(repeat, [taskSchema.intervals.daily], false);
    await chore.set(completedAt, 1, false);
    await clear(chore);
    expect(chore.get(status)).toBeUndefined();
    expect(chore.get(completedAt)).toBeUndefined();
  });

  it('ending a repetition keeps a check of this period, and an import clears nothing', async () => {
    const resource = row();
    await resource.set(repeat, [taskSchema.intervals.daily], false);
    const other = row();
    other.importLoroUpdate(
      resource.getLoroDoc()!.export({ mode: 'snapshot' }),
      true,
    );
    await resource.set(status, [Done], false);
    const stamp = resource.get(completedAt);
    other.remove(repeat);
    resource.importLoroUpdate(other.getLoroDoc()!.export({ mode: 'snapshot' }));
    expect(resource.get(repeat)).toBeUndefined();
    expect(resource.get(completedAt)).toBe(stamp);

    await resource.set(repeat, [taskSchema.intervals.daily], false);
    resource.remove(repeat);
    expect(resource.get(status)).toEqual([Done]);
    expect(resource.get(completedAt)).toBe(stamp);

    // The same edit from elsewhere, on a check of an earlier period.
    await resource.set(repeat, [taskSchema.intervals.daily], false);
    await resource.set(completedAt, 1, false);
    const remote = row();
    remote.importLoroUpdate(
      resource.getLoroDoc()!.export({ mode: 'snapshot' }),
      true,
    );
    remote.getLoroDoc()!.getMap('properties').delete(repeat);
    remote.getLoroDoc()!.commit();
    resource.importLoroUpdate(
      remote.getLoroDoc()!.export({ mode: 'snapshot' }),
    );
    expect(resource.get(repeat)).toBeUndefined();
    expect(resource.get(completedAt)).toBe(1);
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

describe('shared calendar routines', () => {
  it('reads a shared interval tag and ignores anything else', () => {
    expect(frequency([taskSchema.intervals.monthly])).toBe('monthly');
    expect(frequency(taskSchema.intervals.weekly)).toBe('weekly');
    expect(frequency('weekly')).toBeUndefined();
    expect(frequency([])).toBeUndefined();
    expect(frequency(['https://example.com/daily'])).toBeUndefined();
  });

  it('writes a local day with a padded month and day', () => {
    expect(localDateKey(new Date(2026, 0, 5))).toBe('2026-01-05');
  });

  it('ends weeks on Sunday even across a clock change', () => {
    expect(periodEnd('weekly', '2026-03-23')).toBe('2026-03-29');
    expect(periodEnd('weekly', '2026-03-29')).toBe('2026-03-29');
  });
  it('handles leap days, quarter boundaries and years', () => {
    expect(periodEnd('monthly', '2024-02-01')).toBe('2024-02-29');
    expect(periodEnd('quarterly', '2026-03-31')).toBe('2026-03-31');
    expect(periodEnd('quarterly', '2026-04-01')).toBe('2026-06-30');
    expect(periodEnd('yearly', '2026-01-01')).toBe('2026-12-31');
  });
  it('adds an interval in civil days and clamps short months', () => {
    expect(dueAfter('daily', '2026-12-31')).toBe('2027-01-01');
    // The clocks change on 29 March and 25 October in Europe.
    expect(dueAfter('weekly', '2026-03-28')).toBe('2026-04-04');
    expect(dueAfter('weekly', '2026-10-24')).toBe('2026-10-31');
    expect(dueAfter('monthly', '2027-01-31')).toBe('2027-02-28');
    expect(dueAfter('monthly', '2028-01-31')).toBe('2028-02-29');
    expect(dueAfter('monthly', '2026-12-31')).toBe('2027-01-31');
    expect(dueAfter('quarterly', '2026-11-30')).toBe('2027-02-28');
    expect(dueAfter('yearly', '2028-02-29')).toBe('2029-02-28');
  });
  it('keeps a check for a whole interval when it counts from the last time', () => {
    const sunday = new Date(2026, 11, 27, 23, 30).getTime();
    const weekly = [taskSchema.intervals.weekly];
    const done = (today: string, from?: 'last') =>
      isResourceDone(sunday, undefined, weekly, today, from);
    expect(done('2026-12-28')).toBe(false);
    expect(done('2026-12-28', 'last')).toBe(true);
    expect(done('2027-01-02', 'last')).toBe(true);
    expect(done('2027-01-03', 'last')).toBe(false);
  });
  it('shares a check until Monday without accumulating missed periods', () => {
    const [daily, weekly] = (['daily', 'weekly'] as const).map(rule => [
      taskSchema.intervals[rule],
    ]);
    const checked = new Date(2026, 11, 22, 12).getTime();
    const status = [taskSchema.tags.Done];
    expect(isResourceDone(checked, status, weekly, '2026-12-27')).toBe(true);
    expect(isResourceDone(checked, undefined, daily, '2026-12-22')).toBe(true);
    expect(isResourceDone(checked, undefined, daily, '2026-12-23')).toBe(false);
    expect(isResourceDone(checked, status, daily, '2026-12-23')).toBe(false);
    expect(isResourceDone(checked, status, weekly, '2026-12-28')).toBe(false);
    expect(isResourceDone(checked, status, weekly, '2027-02-01')).toBe(false);
    expect(isResourceDone(checked, status, undefined, '2027-02-01')).toBe(true);
    expect(
      isResourceDone(checked, [taskSchema.tags.Todo], weekly, '2026-12-22'),
    ).toBe(false);
  });
});
