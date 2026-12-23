import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { Resource, type Version } from './resource.js';
import { Store } from './store.js';
import { Agent } from './agent.js';
import { taskSchema } from './task-schema.js';
import {
  changeRoutineGoal,
  currentRoutine,
  defaultGoal,
  readRoutine,
  recordRoutineAction,
  recordRoutineStatus,
  routineDue,
  routineEvents,
  routineProgress,
  routineState,
  periodStart,
  taskIsDone,
} from './task-routines.js';

const { repeat, status, routineLog } = taskSchema.properties;
const { daily, weekly } = taskSchema.intervals;
const jo = 'atomic:agent:jo',
  lee = 'atomic:agent:lee';
const today = '2026-12-22';
const now = new Date(2026, 11, 22, 12).getTime();

function row() {
  const store = new Store({ connect: false });
  vi.spyOn(store, 'getAgent').mockReturnValue({ subject: jo } as Agent);
  const task = new Resource('https://example.com/row');
  task.setStore(store);

  return task;
}

describe('routine deadlines', () => {
  it('uses the period end when the day is flexible or invalid', () => {
    expect(routineDue('weekly', today)).toBe('2026-12-27');
    expect(routineDue('weekly', today, '2026-11-31')).toBe('2026-12-27');
    expect(routineDue('daily', today, '2027-01-15')).toBe(today);
  });

  it('starts on the selected date and keeps a missed deadline until the next Monday', () => {
    const due = (day: string) => routineDue('weekly', day, '2026-12-25');
    expect(routineDue('weekly', today, '2026-12-28')).toBe('2026-12-28');
    expect(due(today)).toBe('2026-12-25');
    expect(due('2026-12-27')).toBe('2026-12-25');
    expect(due('2026-12-28')).toBe('2027-01-01');
    expect(routineDue('weekly', '2026-03-29', '2026-03-22')).toBe('2026-03-29');
  });

  it('keeps the original month offset and clamps short months without drifting', () => {
    const monthly = (day: string) => routineDue('monthly', day, '2027-01-31');
    expect(monthly('2028-02-01')).toBe('2028-02-29');
    expect(monthly('2028-03-01')).toBe('2028-03-31');
    expect(routineDue('quarterly', '2027-04-01', '2026-11-15')).toBe(
      '2027-05-15',
    );
    expect(routineDue('yearly', '2027-01-01', '2024-02-29')).toBe('2027-02-28');
  });
});

describe('routine check-ins', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('tracks a first deadline next week and moving it back to this week', async () => {
    const r = row();
    await r.set(repeat, [weekly], false);
    await r.set(taskSchema.properties.repeatOn, '2026-12-28', false);
    expect(readRoutine(r).events.at(-1)).toMatchObject({
      kind: 'start',
      first: '2026-12-28',
    });
    r.remove(taskSchema.properties.repeatOn);
    expect(readRoutine(r).events.at(-1)).toMatchObject({
      kind: 'start',
      first: '2026-12-21',
    });
  });

  it('keeps progress on a day edit and clears the day when changing or ending repetition', async () => {
    const r = row();
    const { repeatOn, dueDate } = taskSchema.properties;
    await r.set(dueDate, '2027-01-01', false);
    await r.set(repeat, [weekly], false);
    await r.set(repeatOn, today, false);
    recordRoutineAction(r, lee, { kind: 'check', amount: 1 });
    const plan = readRoutine(r).plan;
    await r.set(repeatOn, '2026-12-25', false);
    expect(readRoutine(r).plan).toEqual(plan);
    expect(currentRoutine(r, today, jo)?.done).toBe(true);
    await r.set(repeat, [taskSchema.intervals.monthly], false);
    expect(r.get(repeatOn)).toBeUndefined();
    await r.set(repeatOn, '2026-12-31', false);
    r.remove(repeat);
    expect(r.get(repeatOn)).toBeUndefined();
    expect(r.get(dueDate)).toBe('2027-01-01');
    expect(readRoutine(r).entries[0].agent).toBe(lee);
  });

  it('starts the calendar before any check, retains attribution and resets only the current projection', async () => {
    const r = row();
    await r.set(repeat, [daily], false);
    const p = currentRoutine(r, today, jo)!;
    expect(p.plan.at).toBe(now);
    expect(p.items).toHaveLength(0);
    recordRoutineAction(r, lee, { kind: 'check', amount: 1 });
    expect(taskIsDone(r, today, jo)).toBe(true);
    recordRoutineAction(r, jo, { kind: 'check', amount: 1 });
    expect(readRoutine(r).entries).toHaveLength(1);
    expect(readRoutine(r).entries[0]).toMatchObject({
      agent: lee,
      at: now,
      amount: 1,
    });
    expect(taskIsDone(r, '2026-12-23', jo)).toBe(false);
    vi.setSystemTime(now + 86400000);
    recordRoutineAction(r, jo, { kind: 'skip' });
    expect(currentRoutine(r, '2026-12-23', lee)).toMatchObject({
      skipped: true,
      done: false,
    });
    expect(currentRoutine(r, '2026-12-24', lee)).toMatchObject({
      skipped: false,
      done: false,
      items: [],
    });
    expect(taskIsDone(r, today, jo)).toBe(true);
  });

  it('merges two simultaneous contributions on the same saved task and can correct just one', async () => {
    const a = row(),
      b = row();
    await a.set(repeat, [weekly], false);
    changeRoutineGoal(a, { target: 2, unit: '', personal: false });
    const copy = (from: Resource, to: Resource) =>
      to.importLoroUpdate(from.getLoroDoc()!.export({ mode: 'snapshot' }));
    copy(a, b);
    recordRoutineAction(a, jo, { kind: 'check', amount: 1 });
    recordRoutineAction(b, lee, { kind: 'check', amount: 1 });
    copy(a, b);
    copy(b, a);

    for (const resource of [a, b]) {
      const { entries, plan } = readRoutine(resource);
      expect(entries.map(e => e.agent).sort()).toEqual([jo, lee]);
      expect(routineProgress(entries, plan!, today, jo).done).toBe(true);
    }

    const first = readRoutine(a).entries.find(e => e.agent === jo)!;
    recordRoutineAction(a, jo, { kind: 'undo', entry: first.id });
    const state = readRoutine(a);
    expect(state.entries.map(e => e.agent)).toEqual([lee]);
    expect(state.events.at(-1)).toMatchObject({
      kind: 'undo',
      entry: first.id,
      agent: jo,
    });
  });

  it('keeps individual goals separate and supports fractional progress and backdating', async () => {
    const r = row();
    await r.set(repeat, [daily], false);
    changeRoutineGoal(r, { target: 0.3, unit: 'L', personal: true });
    const at = now + 12000;
    vi.setSystemTime(now + 86400000);
    recordRoutineAction(r, lee, { kind: 'check', amount: 0.1, at });
    expect(currentRoutine(r, today, jo)?.amount).toBe(0);
    expect(currentRoutine(r, today, lee)?.amount).toBe(0.1);
    recordRoutineAction(r, lee, { kind: 'check', amount: 0.2, at: at + 10 });
    expect(currentRoutine(r, today, lee)).toMatchObject({
      done: true,
      amount: 0.3,
    });
    const entry = readRoutine(r).entries[0];
    expect(entry.recordedAt).toBe(now + 86400000);
    recordRoutineAction(r, jo, { kind: 'undo', entry: entry.id });
    expect(taskIsDone(r, today, lee)).toBe(true);
    expect(taskIsDone(r, '2026-12-23', lee)).toBe(false);
  });

  it('preserves stopped schedules and does not apply prior work to a new goal', async () => {
    const r = row();
    await r.set(repeat, [weekly], false);
    await r.set(status, [taskSchema.tags.Done], false);
    expect(readRoutine(r).entries[0]?.agent).toBe(jo);
    await r.set(status, [taskSchema.tags.Todo], false);
    expect(currentRoutine(r, today, jo)?.amount).toBe(0);
    recordRoutineAction(r, lee, { kind: 'check', amount: 1 });
    r.remove(repeat);
    expect(readRoutine(r).plan).toBeUndefined();
    await r.set(repeat, [daily], false);
    expect(readRoutine(r).entries[0].agent).toBe(lee);
    expect(taskIsDone(r, today, lee)).toBe(false);
  });

  it('does not invent authors for legacy completions and ignores malformed data', () => {
    const state = routineState(
      'weekly',
      [null, { kind: 'check' }, 'bad'],
      now,
      undefined,
    );
    expect(state.entries[0]).toMatchObject({ agent: '', at: now });
    expect(periodStart('weekly', '2026-01-01')).toBe('2025-12-29');
    expect(periodStart('quarterly', '2026-12-31')).toBe('2026-10-01');
  });

  it('rejects invalid quantities, times and actorless submissions', async () => {
    const r = row();
    await r.set(repeat, [daily], false);
    for (const amount of [0, -1, NaN, 0.5, Infinity])
      expect(() =>
        recordRoutineAction(r, jo, { kind: 'check', amount }),
      ).toThrow();
    for (const at of [now - 86400000, now + 1, NaN])
      expect(() => recordRoutineAction(r, jo, { kind: 'skip', at })).toThrow();
    expect(() => recordRoutineAction(r, '', { kind: 'skip' })).toThrow();
    expect(readRoutine(r).entries).toHaveLength(0);
  });

  it('counts an entry that is stored twice once', async () => {
    const r = row();
    await r.set(repeat, [weekly], false);
    changeRoutineGoal(r, { target: 2, unit: '', personal: false });
    recordRoutineAction(r, jo, { kind: 'check', amount: 1 });
    const log = r.get(routineLog) as never[];
    await r.set(routineLog, [...log, ...log], false);
    expect(routineEvents(r.get(routineLog))).toHaveLength(3);
    expect(currentRoutine(r, today, jo)).toMatchObject({
      amount: 1,
      done: false,
    });
    recordRoutineAction(r, lee, { kind: 'check', amount: 1 });
    expect(log).toHaveLength(3);
    expect(r.get(routineLog)).toHaveLength(7);
    expect(taskIsDone(r, today)).toBe(true);
  });

  it('can be checked again after an older client changed the interval twice', async () => {
    const plan = { ...defaultGoal, kind: 'plan', at: now - 1 };
    const r = row();
    await r.set(repeat, [weekly], false);
    await r.set(
      routineLog,
      [
        { ...plan, id: 'initial-weekly', rule: 'weekly' },
        {
          kind: 'check',
          id: 'legacy',
          agent: '',
          plan: 'initial-weekly',
          at: now - 1,
          recordedAt: now - 1,
          amount: 1,
        },
        { ...plan, id: 'monthly', rule: 'monthly' },
      ],
      false,
    );
    await r.set(taskSchema.properties.completedAt, now, false);
    expect(taskIsDone(r, today, jo)).toBe(false);
    recordRoutineAction(r, jo, { kind: 'check', amount: 1 });
    expect(taskIsDone(r, today, jo)).toBe(true);
    expect(readRoutine(r).events).toHaveLength(5);
  });

  it('reopens a task that two people checked at the same time', async () => {
    const a = row(),
      b = row();
    await a.set(repeat, [weekly], false);
    const copy = (from: Resource, to: Resource) =>
      to.importLoroUpdate(from.getLoroDoc()!.export({ mode: 'snapshot' }));
    copy(a, b);
    recordRoutineAction(a, jo, { kind: 'check', amount: 1 });
    recordRoutineAction(b, lee, { kind: 'check', amount: 1 });
    copy(b, a);
    recordRoutineStatus(a, jo, false);
    expect(readRoutine(a).entries).toHaveLength(0);
  });

  describe('restoring a version', () => {
    const { repeatOn, completedAt } = taskSchema.properties;
    const DESCRIPTION = 'https://atomicdata.dev/properties/description';

    function restorable() {
      const r = row();
      vi.spyOn(r, 'save').mockResolvedValue(undefined as never);

      return r;
    }

    const versionOf = (r: Resource) =>
      ({
        propvals: new Map(Object.entries(structuredClone(r.getPropVals()))),
      }) as unknown as Version;

    it('keeps every check-in made since, and today’s status', async () => {
      const r = restorable();
      await r.set(status, [taskSchema.tags.Todo], false);
      await r.set(DESCRIPTION, 'old', false);
      await r.set(repeat, [weekly], false);
      await r.set(repeatOn, '2026-12-25', false);
      const version = versionOf(r);
      changeRoutineGoal(r, { target: 2, unit: '', personal: false });
      changeRoutineGoal(r, { target: 1, unit: '', personal: false });
      await r.set(status, [taskSchema.tags.Done], false);
      await r.set(DESCRIPTION, 'new', false);
      const log = structuredClone(r.get(routineLog));

      await r.setVersion(version);
      expect(r.get(DESCRIPTION)).toBe('old');
      expect(r.get(routineLog)).toEqual(log);
      expect(r.get(status)).toEqual([taskSchema.tags.Done]);
      expect(r.get(completedAt)).toBe(now);
      expect(r.get(repeatOn)).toBe('2026-12-25');
    });

    it('keeps a log the version did not have yet', async () => {
      const r = restorable();
      await r.set(DESCRIPTION, 'old', false);
      const version = versionOf(r);
      await r.set(repeat, [weekly], false);
      recordRoutineAction(r, lee, { kind: 'check', amount: 1 });
      await r.set(status, [taskSchema.tags.Done], false);
      const log = structuredClone(r.get(routineLog)) as unknown[];

      await r.setVersion(version);
      expect(r.get(repeat)).toBeUndefined();
      expect(r.get(status)).toBeUndefined();
      expect(r.get(completedAt)).toBeUndefined();
      const after = r.get(routineLog) as unknown[];
      expect(after.slice(0, log.length)).toEqual(log);
      expect(after.slice(log.length)).toMatchObject([{ kind: 'stop' }]);
    });

    it('records one plan with the goal of the version when the interval changes', async () => {
      const r = restorable();
      await r.set(repeat, [weekly], false);
      const goal = { target: 3, unit: 'km', personal: true };
      changeRoutineGoal(r, goal);
      await r.set(repeatOn, '2026-12-25', false);
      await r.set(completedAt, now - 1000, false);
      const version = versionOf(r);
      r.remove(completedAt);
      await r.set(repeat, [daily], false);
      changeRoutineGoal(r, { target: 1, unit: '', personal: false });
      recordRoutineAction(r, lee, { kind: 'check', amount: 1 });
      const log = structuredClone(r.get(routineLog)) as unknown[];

      await r.setVersion(version);
      const after = r.get(routineLog) as { kind: string }[];
      expect(after.slice(0, log.length)).toEqual(log);
      const added = after.slice(log.length);
      expect(added.filter(e => e.kind !== 'start')).toMatchObject([
        { kind: 'plan', rule: 'weekly', ...goal },
      ]);
      expect(r.get(repeat)).toEqual([weekly]);
      expect(r.get(repeatOn)).toBe('2026-12-25');
      expect(r.get(completedAt)).toBeUndefined();
    });

    it('starts repeating again without inventing a check', async () => {
      const r = restorable();
      await r.set(repeat, [weekly], false);
      const version = versionOf(r);
      r.remove(repeat);
      await r.set(completedAt, now, false);

      await r.setVersion(version);
      expect(readRoutine(r).entries).toHaveLength(0);
      expect(readRoutine(r).events.map(e => e.kind)).toEqual([
        'plan',
        'stop',
        'plan',
      ]);
      expect(r.get(completedAt)).toBe(now);
    });

    it('restores the status of a version that does not repeat', async () => {
      const r = restorable();
      await r.set(status, [taskSchema.tags.Done], false);
      const version = versionOf(r);
      vi.setSystemTime(now + 5000);
      await r.set(status, [taskSchema.tags.Todo], false);

      await r.setVersion(version);
      expect(r.get(status)).toEqual([taskSchema.tags.Done]);
      expect(r.get(completedAt)).toBe(now);
      expect(r.get(routineLog)).toBeUndefined();
    });
  });
});
