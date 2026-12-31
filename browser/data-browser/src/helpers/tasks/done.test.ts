import { describe, expect, it, vi } from 'vitest';
import {
  AtomicError,
  core,
  ErrorType,
  Resource,
  Store,
  taskSchema,
  type Agent,
} from '@tomic/react';
import {
  currentRoutine,
  readRoutine,
  localDateKey,
  scheduleValues,
  type Frequency,
} from '@tomic/lib';
import { saveRoutineEdit, setDone, setRepeat, stopRepeating } from './done';
import { isTaskDone } from './subtasks';
import { applyTaskCompletion } from '@tomic/table-page/TablePage/taskCompletion';
import { TASK_DRIVE, TaskParentError } from './workflow';

const { status, completedAt, repeat } = taskSchema.properties;
const { Todo, Doing, Done } = taskSchema.tags;

async function resource(values: Record<string, unknown> = {}) {
  const store = new Store({ connect: false });
  store.injectFetch(async () => {
    throw new Error('Unexpected network access');
  });
  const r = new Resource('https://example.com/item');
  r.setStore(store);

  for (const [prop, value] of Object.entries(values)) {
    await r.set(prop, value as never, false);
  }

  const save = vi.spyOn(r, 'save').mockResolvedValue(undefined as never);

  return { r, save, store };
}

describe('setDone', () => {
  it('logs each check once on a shared goal and reopens only the corrected contribution', async () => {
    const { r, store, save } = await resource({
      [taskSchema.properties.repeat]: [taskSchema.intervals.weekly],
      [status]: [Todo],
    });
    const actor = vi
      .spyOn(store, 'getAgent')
      .mockReturnValue({ subject: 'atomic:agent:jo' } as Agent);
    const id = readRoutine(r).plan!.id;
    await saveRoutineEdit(
      r,
      store,
      { kind: 'goal', goal: { personal: false, target: 2, unit: '' } },
      id,
    );
    await setDone(r, true, store);
    expect(r.get(completedAt)).toBeUndefined();
    expect(r.get(status)).toEqual([Todo]);
    actor.mockReturnValue({ subject: 'atomic:agent:lee' } as Agent);
    await setDone(r, true, store);
    expect(r.get(status)).toEqual([Done]);
    expect(readRoutine(r).entries.map(e => e.agent)).toEqual([
      'atomic:agent:jo',
      'atomic:agent:lee',
    ]);
    await setDone(r, false, store);
    expect(readRoutine(r).entries.map(e => e.agent)).toEqual([
      'atomic:agent:jo',
    ]);
    expect(save).toHaveBeenCalledTimes(4);
  });
  it('reopens a chore that was checked twice, in one save', async () => {
    const { r, store, save } = await resource({
      [repeat]: [taskSchema.intervals.weekly],
      [status]: [Todo],
    });
    vi.spyOn(store, 'getAgent').mockReturnValue({
      subject: 'atomic:agent:jo',
    } as Agent);
    await setDone(r, true, store);
    // The same period, checked by someone else before the two synced.
    const [check] = readRoutine(r).entries;
    r.pushListItem(taskSchema.properties.routineLog, {
      ...check,
      id: 'other',
      agent: 'atomic:agent:lee',
    });
    save.mockClear();
    await setDone(r, false, store);
    expect(readRoutine(r).entries).toHaveLength(0);
    expect(r.get(status)).toEqual([Todo]);
    expect(r.get(completedAt)).toBeUndefined();
    expect(save).toHaveBeenCalledTimes(1);
  });
  it('does not close the shared status when an individual goal is met or skipped', async () => {
    const { r, store } = await resource({
      [taskSchema.properties.repeat]: [taskSchema.intervals.daily],
      [status]: [Todo],
    });
    const jo = 'atomic:agent:jo',
      lee = 'atomic:agent:lee';
    const actor = vi
      .spyOn(store, 'getAgent')
      .mockReturnValue({ subject: jo } as Agent);
    const prev = readRoutine(r).plan!.id;
    await saveRoutineEdit(
      r,
      store,
      { kind: 'goal', goal: { personal: true, target: 1, unit: 'L' } },
      prev,
    );
    const id = readRoutine(r).plan!.id;
    await expect(
      saveRoutineEdit(r, store, { kind: 'skip' }, prev),
    ).rejects.toThrow('schedule');
    await saveRoutineEdit(r, store, { kind: 'check', amount: 0.3 }, id);
    await setDone(r, true, store);
    actor.mockReturnValue({ subject: lee } as Agent);
    await saveRoutineEdit(r, store, { kind: 'skip' }, id);
    const today = localDateKey(new Date());
    expect(currentRoutine(r, today, jo)).toMatchObject({
      amount: 1,
      done: true,
      skipped: false,
    });
    expect(currentRoutine(r, today, lee)).toMatchObject({
      amount: 0,
      done: false,
      skipped: true,
    });
    expect(r.get(status)).toEqual([Todo]);
    expect(r.get(completedAt)).toBeUndefined();
  });

  it('switches to an interval after the last time and back, in one save each', async () => {
    const { r, save, store } = await resource({ [status]: [Todo] });
    const { repeatOn } = taskSchema.properties;
    vi.spyOn(store, 'getAgent').mockReturnValue({
      subject: 'atomic:agent:jo',
    } as Agent);
    await setRepeat(r, 'weekly', localDateKey(new Date()));
    const goal = { personal: true, target: 2, unit: 'L' };
    const { id } = readRoutine(r).plan!;
    await saveRoutineEdit(r, store, { kind: 'goal', goal }, id);
    save.mockClear();
    const plans = () => readRoutine(r).events.filter(e => e.kind === 'plan');

    await setRepeat(r, 'monthly', undefined, 'last');
    expect(save).toHaveBeenCalledTimes(1);
    expect(plans()).toHaveLength(3);
    expect(readRoutine(r).plan).toMatchObject({
      rule: 'monthly',
      from: 'last',
      personal: true,
      target: 1,
      unit: '',
    });
    expect(r.get(repeatOn)).toBeUndefined();
    await setRepeat(r, 'monthly');
    expect(plans()).toHaveLength(4);
    expect(readRoutine(r).plan).not.toHaveProperty('from');
    expect(save).toHaveBeenCalledTimes(2);
  });

  it.each<[Frequency, string?, 'last'?]>([
    ['daily'],
    ['weekly'],
    ['weekly', localDateKey(new Date(Date.now() + 6 * 86_400_000))],
    ['monthly', localDateKey(new Date())],
    ['weekly', undefined, 'last'],
    ['yearly', undefined, 'last'],
  ])(
    'creates a task that repeats %s on %s from %s as setting it later does',
    async (rule, repeatOn, from) => {
      const { dueDate } = taskSchema.properties;
      const later = await resource({
        [status]: [Todo],
        [dueDate]: '2026-12-28',
      });
      await setRepeat(later.r, rule, repeatOn, from);
      expect(later.r.get(dueDate)).toBeUndefined();
      const values = scheduleValues({ repeat: rule, repeatOn, from });
      expect(values[taskSchema.properties.dueDate]).toBeNull();
      delete values[taskSchema.properties.dueDate];
      const store = new Store({ connect: false });
      vi.spyOn(store, 'getAgent').mockReturnValue(undefined as never);
      const created = await store.newResource({
        subject: 'https://example.com/created',
        parent: 'https://example.com/table',
        propVals: { [status]: [Todo], ...values } as never,
      });
      const schedule = (r: Resource) => ({
        repeat: r.get(repeat),
        repeatOn: r.get(taskSchema.properties.repeatOn),
        log: readRoutine(r).events.map(event => ({ ...event, id: '', at: 0 })),
      });
      expect(schedule(created)).toEqual(schedule(later.r));
      expect(
        readRoutine(created).events.filter(e => e.kind === 'plan'),
      ).toHaveLength(1);
    },
  );

  it('stamps the check that counts for an interval after the last time', async () => {
    const { r, store } = await resource({ [status]: [Todo] });
    vi.spyOn(store, 'getAgent').mockReturnValue({
      subject: 'atomic:agent:jo',
    } as Agent);
    await setRepeat(r, 'weekly', undefined, 'last');
    // Created nine days ago and done three days ago.
    const daysAgo = (days: number) => Date.now() - days * 86_400_000;
    const [plan] = readRoutine(r).events;
    const log = taskSchema.properties.routineLog;
    await r.set(log, [{ ...plan, at: daysAgo(9) }] as never, false);
    const edit = (at?: number) =>
      saveRoutineEdit(
        r,
        store,
        { kind: 'check', amount: 1, at, again: true },
        plan.id,
      );
    const [first, older] = [daysAgo(3), daysAgo(5)];
    await edit(first);
    expect(r.get(completedAt)).toBe(first);
    await edit(older);
    expect(r.get(completedAt)).toBe(first);
    await edit();
    expect(r.get(completedAt)).toBeGreaterThan(first);
    await setDone(r, false, store);
    expect(r.get(status)).toEqual([Done]);
    expect(r.get(completedAt)).toBe(first);
    await setDone(r, false, store);
    await setDone(r, false, store);
    expect(r.get(status)).toEqual([Todo]);
    expect(r.get(completedAt)).toBeUndefined();
  });

  it('refreshes an old routine check and supports undo', async () => {
    const { r, store } = await resource({
      [taskSchema.properties.repeat]: [taskSchema.intervals.daily],
      [status]: [Done],
      [completedAt]: 1,
    });
    vi.spyOn(store, 'getAgent').mockReturnValue({
      subject: 'atomic:agent:jo',
    } as Agent);
    await setDone(r, true, store);
    expect(r.get(completedAt)).toBeGreaterThan(1);
    await setDone(r, false, store);
    expect(r.get(completedAt)).toBeUndefined();
  });
  it('stops repeating a chore last checked in an earlier period, still open', async () => {
    const { r, save, store } = await resource({
      [repeat]: [taskSchema.intervals.daily],
      [status]: [Done],
      [completedAt]: 1,
    });
    await stopRepeating(r, store);
    expect(r.get(repeat)).toBeUndefined();
    expect(r.get(status)).toEqual([Todo]);
    expect(r.get(completedAt)).toBeUndefined();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('stops repeating a chore checked in this period, still done', async () => {
    const { r, save, store } = await resource({
      [repeat]: [taskSchema.intervals.daily],
      [status]: [Done],
    });
    const stamp = r.get(completedAt);
    await stopRepeating(r, store);
    expect(r.get(repeat)).toBeUndefined();
    expect(r.get(status)).toEqual([Done]);
    expect(r.get(completedAt)).toBe(stamp);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('marks a resource without a status done by completed-at alone', async () => {
    const { r, save, store } = await resource();
    await setDone(r, true, store);
    expect(typeof r.get(completedAt)).toBe('number');
    expect(r.get(status)).toBeUndefined();
    expect(save).toHaveBeenCalled();

    await setDone(r, false, store);
    expect(r.get(completedAt)).toBeUndefined();
  });

  it('moves a task status along: Done, and Todo when reopened', async () => {
    const { r, store } = await resource({ [status]: [Doing] });
    await setDone(r, true, store);
    expect(r.get(status)).toEqual([Done]);
    expect(typeof r.get(completedAt)).toBe('number');

    await setDone(r, false, store);
    expect(r.get(status)).toEqual([Todo]);
    expect(r.get(completedAt)).toBeUndefined();
  });

  it('stamps a legacy Done row that has no completed-at', async () => {
    const { r, store } = await resource({ [status]: [Done] });
    // A row from before completed-at: Done, but never stamped.
    r.remove(completedAt);
    await setDone(r, true, store);
    expect(r.get(status)).toEqual([Done]);
    expect(typeof r.get(completedAt)).toBe('number');
  });
});

describe('setDone on a table with a task workflow', () => {
  const column = 'https://example.com/stage';
  const [queued, building, shipped] = ['queued', 'building', 'shipped'].map(
    tag => `https://example.com/${tag}`,
  );

  async function mappedRow(stage: string) {
    const { r, store } = await resource({
      [core.properties.parent]: 'https://example.com/table',
      [column]: [stage],
    });
    const table = new Resource('https://example.com/table');
    table.setStore(store);

    for (const [prop, value] of [
      [taskSchema.properties.statusProperty, column],
      [taskSchema.properties.todoStatus, queued],
      [taskSchema.properties.doingStatus, building],
      [taskSchema.properties.doneStatus, shipped],
    ])
      await table.set(prop, value, false);

    store.addResource(table);

    return { r, store };
  }

  it('uses the stamped drive to recover a missing parent before changing the workflow', async () => {
    const { r, store } = await mappedRow(building);
    await r.set(TASK_DRIVE, 'atomic:work', false);
    const parent = r.get(core.properties.parent)!;
    const table = await store.getResource(parent);
    const missing = new Resource(parent);
    missing.setError(new Error('DID Resource private-id not found locally'));
    vi.spyOn(store, 'getLocalResource').mockRejectedValue(missing.error);
    const remote = vi
      .spyOn(store, 'fetchResourceFromServer')
      .mockResolvedValueOnce(missing)
      .mockResolvedValueOnce(table);
    const onReady = vi.fn();
    const options = { drive: 'atomic:other', onReady };

    await expect(setDone(r, true, store, options)).rejects.toBeInstanceOf(
      TaskParentError,
    );
    expect(r.get(column)).toEqual([building]);
    expect(r.get(completedAt)).toBeUndefined();
    expect(r.save).not.toHaveBeenCalled();
    expect(onReady).not.toHaveBeenCalled();

    await setDone(r, true, store, options);
    expect(remote.mock.calls).toEqual([
      [parent, { drive: 'atomic:work' }],
      [parent, { drive: 'atomic:work' }],
    ]);
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(r.get(column)).toEqual([shipped]);
    expect(r.save).toHaveBeenCalledTimes(1);
  });

  it('uses the assignment drive when the row has no stamp and leaves a missed check-in untouched', async () => {
    const { r, store, save } = await resource({
      [core.properties.parent]: 'atomic:table',
      [repeat]: [taskSchema.intervals.weekly],
      [status]: [Todo],
    });
    vi.spyOn(store, 'getAgent').mockReturnValue({
      subject: 'atomic:agent:jo',
    } as Agent);
    const remote = vi
      .spyOn(store, 'fetchResourceFromServer')
      .mockRejectedValue(new Error('private request'));
    await expect(
      setDone(r, true, store, { drive: 'atomic:team' }),
    ).rejects.toBeInstanceOf(TaskParentError);
    expect(remote).toHaveBeenCalledWith('atomic:table', {
      drive: 'atomic:team',
    });
    expect(readRoutine(r).entries).toHaveLength(0);
    expect(r.get(status)).toEqual([Todo]);
    expect(save).not.toHaveBeenCalled();
  });

  it('is done without its columns for someone who may not read the table', async () => {
    const { r, store } = await resource({
      [core.properties.parent]: 'atomic:table',
      [status]: [Todo],
    });
    vi.spyOn(store, 'fetchResourceFromServer').mockRejectedValue(
      new AtomicError('No read right', ErrorType.Unauthorized),
    );
    await setDone(r, true, store, { drive: 'atomic:team' });
    expect(r.get(status)).toEqual([Done]);
    expect(typeof r.get(completedAt)).toBe('number');
    expect(r.save).toHaveBeenCalledTimes(1);
  });

  it('keeps unhosted parent lookups local and reuses a ready parent offline', async () => {
    const { r, store } = await mappedRow(building);
    const parent = r.get(core.properties.parent)!;
    const remote = vi.spyOn(store, 'fetchResourceFromServer');
    await setDone(r, true, store, { drive: 'atomic:work' });
    expect(r.get(column)).toEqual([shipped]);
    store.registerUnhostedDrive('atomic:home');
    const local = vi
      .spyOn(store, 'getLocalResource')
      .mockRejectedValue(new Error('missing'));
    await expect(
      setDone(r, false, store, { drive: 'atomic:home' }),
    ).rejects.toBeInstanceOf(TaskParentError);
    expect(local).toHaveBeenCalledWith(parent);
    expect(remote).not.toHaveBeenCalled();
    expect(r.get(column)).toEqual([shipped]);
    expect(r.save).toHaveBeenCalledTimes(1);
    store.unregisterUnhostedDrive('atomic:home');
  });

  it('moves the row to the Done column and stamps completed-at, which every client reads', async () => {
    const { r, store } = await mappedRow(building);
    await setDone(r, true, store);
    expect(r.get(column)).toEqual([shipped]);
    expect(typeof r.get(completedAt)).toBe('number');
    expect(r.get(status)).toBeUndefined();

    await setDone(r, false, store);
    expect(r.get(column)).toEqual([queued]);
    expect(r.get(completedAt)).toBeUndefined();
  });

  it('keeps an existing canonical task status consistent with the mapped lane in one save', async () => {
    const { r, store } = await mappedRow(building);
    await r.set(status, [Doing], false);
    await setDone(r, true, store);
    expect(r.save).toHaveBeenCalledTimes(1);
    expect(r.get(column)).toEqual([shipped]);
    expect(r.get(status)).toEqual([Done]);
    expect(r.get(completedAt)).toEqual(expect.any(Number));

    await setDone(r, false, store);
    expect(r.save).toHaveBeenCalledTimes(2);
    expect(r.get(column)).toEqual([queued]);
    expect(r.get(status)).toEqual([Todo]);
    expect(r.get(completedAt)).toBeUndefined();
  });

  it('moves the row back to the Todo column when it stops repeating while open', async () => {
    const { r, store } = await mappedRow(shipped);
    await r.set(repeat, [taskSchema.intervals.daily], false);
    await r.set(completedAt, 1, false);
    await stopRepeating(r, store);
    expect(r.save).toHaveBeenCalledTimes(1);
    expect(r.get(column)).toEqual([queued]);
    expect(r.get(completedAt)).toBeUndefined();
  });

  describe('dragging a routine across the Done boundary of a mapped board', () => {
    const jo = 'atomic:agent:jo';
    const today = localDateKey(new Date());

    // Kanban sets its own column first, then calls this and saves.
    const drag = async (r: Resource, done: boolean) => {
      await r.set(column, [done ? shipped : building], false);
      await applyTaskCompletion(r, done, jo);
    };

    async function routine() {
      const { r, store } = await mappedRow(building);
      vi.spyOn(store, 'getAgent').mockReturnValue({ subject: jo } as Agent);
      await r.set(repeat, [taskSchema.intervals.weekly], false);

      return { r, store };
    }

    it('records a check, and undoes it when dragged out', async () => {
      const { r } = await routine();
      await drag(r, true);
      expect(currentRoutine(r, today, jo)?.done).toBe(true);
      expect(readRoutine(r).entries).toMatchObject([{ agent: jo, amount: 1 }]);
      expect(r.get(completedAt)).toEqual(expect.any(Number));
      await drag(r, false);
      expect(currentRoutine(r, today, jo)?.done).toBe(false);
      expect(readRoutine(r).entries).toHaveLength(0);
      expect(r.get(completedAt)).toBeUndefined();
    });

    it('names who dragged a routine without a log, not a legacy check', async () => {
      const { r } = await routine();
      r.remove(taskSchema.properties.routineLog);
      await drag(r, true);
      expect(readRoutine(r).entries.map(e => e.agent)).toEqual([jo]);
    });

    it('adds no second event when the check already moved the card', async () => {
      const { r, store } = await routine();
      await setDone(r, true, store);
      expect(r.get(column)).toEqual([shipped]);
      expect(readRoutine(r).events).toHaveLength(2);
      await drag(r, true);
      expect(readRoutine(r).events).toHaveLength(2);
      await setDone(r, false, store);
      expect(readRoutine(r).events).toHaveLength(3);
    });

    it.each([
      { target: 1, unit: '', personal: true },
      { target: 2, unit: '', personal: false },
    ])('leaves the log of a larger or personal goal alone', async goal => {
      const { r, store } = await routine();
      const id = readRoutine(r).plan!.id;
      await saveRoutineEdit(r, store, { kind: 'goal', goal }, id);
      await drag(r, true);
      expect(readRoutine(r).entries).toHaveLength(0);
      expect(r.get(completedAt)).toEqual(expect.any(Number));
    });
  });
});

describe('subtasks', () => {
  const rowClass = 'https://example.com/task-class';

  async function family(parentValues: Record<string, unknown>) {
    const {
      r: child,
      save,
      store,
    } = await resource({
      [core.properties.isA]: [rowClass],
      [core.properties.parent]: 'https://example.com/parent',
    });
    const parent = new Resource('https://example.com/parent');
    parent.applyHydratedValues([
      [core.properties.isA, [rowClass]],
      ...Object.entries(parentValues),
    ] as never);
    const schema = new Resource(rowClass);
    schema.applyHydratedValues([[core.properties.recommends, [status]]]);

    for (const known of [parent, schema]) {
      known.loading = false;
      store.resources.set(known.subject, known);
    }

    return { child, parent, save, store };
  }

  it('get a new time when their tick is from an earlier round', async () => {
    const { child, store } = await family({
      [repeat]: [taskSchema.intervals.daily],
    });
    const old = Date.now() - 3 * 86_400_000;

    for (const done of [undefined, [Done]]) {
      if (done) await child.set(status, done, false);
      await child.set(completedAt, old, false);
      expect(isTaskDone(store, child)).toBe(false);
      await setDone(child, true, store);
      expect(child.get(completedAt)).toBeGreaterThan(old);
      expect(isTaskDone(store, child)).toBe(true);
    }

    await setDone(child, false, store);
    expect(isTaskDone(store, child)).toBe(false);
  });

  it('keep their time under a task that does not repeat', async () => {
    const { child, store } = await family({});
    await child.set(completedAt, 5, false);
    await setDone(child, true, store);
    expect(child.get(completedAt)).toBe(5);
  });
});
