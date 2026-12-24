import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { Resource, type Version } from './resource.js';
import { Store } from './store.js';
import { Agent } from './agent.js';
import { isSubtask, taskSchema } from './task-schema.js';
import {
  changeRoutineGoal,
  currentRoutine,
  defaultGoal,
  readRoutine,
  recordRoutineAction,
  recordRoutineStatus,
  recordSchedule,
  reopenRoutine,
  routineDue,
  routineEvents,
  routineProgress,
  routineState,
  periodStart,
  subtaskIsDone,
  taskIsDone,
  tickedThisRound,
  type RoutineEvent,
  type RoutinePlan,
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

  describe('an interval after the last time', () => {
    const { repeatOn, completedAt } = taskSchema.properties;
    const last = {
      target: 1,
      unit: '',
      personal: false,
      from: 'last',
    } as const;
    const calendar = { ...last, from: undefined };
    const at = (day: string, time = '12:00') =>
      new Date(`${day}T${time}:00`).getTime();
    const go = (day: string, time?: string) => vi.setSystemTime(at(day, time));
    const switchTo = (r: Resource, goal: typeof last | typeof calendar) =>
      recordSchedule(r, r.get(repeat), r.get(repeat), goal);

    /** Weekly after the last time, from Friday 25 December 2026. */
    async function plants(personal = false) {
      go('2026-12-25');
      const r = row();
      await r.set(repeat, [weekly], false);
      switchTo(r, { ...last, personal } as typeof last);

      return r;
    }

    const on = (r: Resource, day: string, agent = jo) => {
      const { done, skipped, due } = currentRoutine(r, day, agent)!;

      return [done ? 'done' : skipped ? 'skipped' : 'open', due];
    };

    const check = (r: Resource, agent = jo) =>
      recordRoutineAction(r, agent, { kind: 'check', amount: 1 });

    it('done on Sunday is not open on Monday, but a week later', async () => {
      const r = await plants();
      expect(on(r, '2026-12-25')).toEqual(['open', '2026-12-25']);
      expect(on(r, '2026-12-27')).toEqual(['open', '2026-12-25']);
      go('2026-12-27', '23:59');
      check(r);
      expect(on(r, '2026-12-28')).toEqual(['done', '2027-01-03']);
      expect(on(r, '2027-01-02')).toEqual(['done', '2027-01-03']);
      expect(on(r, '2027-01-03')).toEqual(['open', '2027-01-03']);
      expect(on(r, '2027-02-03')).toEqual(['open', '2027-01-03']);
      // Late: missed weeks do not pile up.
      go('2027-01-20', '00:01');
      check(r);
      expect(on(r, '2027-01-20')).toEqual(['done', '2027-01-27']);
    });

    it('can be done early, only on purpose, and keeps an earlier entry in its place', async () => {
      const r = await plants();
      go('2026-12-27');
      check(r);
      go('2026-12-30');
      check(r);
      recordRoutineStatus(r, jo, true);
      expect(readRoutine(r).entries).toHaveLength(1);
      const again = { kind: 'check', amount: 1, again: true } as const;
      recordRoutineAction(r, lee, again);
      expect(on(r, '2026-12-30')).toEqual(['done', '2027-01-06']);
      recordRoutineAction(r, jo, { ...again, at: at('2026-12-26') });
      expect(readRoutine(r).entries).toHaveLength(3);
      expect(on(r, '2026-12-30')).toEqual(['done', '2027-01-06']);
    });

    it('can start from a time before the task repeated', async () => {
      const r = await plants();
      const before = {
        kind: 'check',
        amount: 1,
        at: at('2026-12-22'),
      } as const;
      recordRoutineAction(r, jo, before);
      expect(on(r, '2026-12-28')).toEqual(['done', '2026-12-29']);
      switchTo(r, calendar);
      expect(() => recordRoutineAction(r, jo, before)).toThrow('schedule');
    });

    it('a skip moves it an interval on, and a check still counts', async () => {
      const r = await plants();
      recordRoutineAction(r, jo, { kind: 'skip' });
      recordRoutineAction(r, jo, { kind: 'skip' });
      expect(readRoutine(r).entries).toHaveLength(1);
      expect(on(r, '2026-12-31')).toEqual(['skipped', '2027-01-01']);
      expect(on(r, '2027-01-01')).toEqual(['open', '2027-01-01']);
      go('2026-12-28');
      check(r);
      expect(on(r, '2026-12-28')).toEqual(['done', '2027-01-04']);
    });

    it('unchecking undoes every check of the last day and none before', async () => {
      const r = await plants();
      check(r);
      go('2026-12-28', '09:00');
      const again = { kind: 'check', amount: 1, again: true } as const;
      recordRoutineAction(r, jo, again);
      go('2026-12-28', '10:00');
      recordRoutineAction(r, lee, again);
      reopenRoutine(r, jo);
      expect(readRoutine(r).entries.map(e => e.at)).toEqual([at('2026-12-25')]);
      expect(on(r, '2026-12-28')).toEqual(['done', '2027-01-01']);
      reopenRoutine(r, jo);
      expect(on(r, '2026-12-28')).toEqual(['open', '2026-12-25']);
    });

    it('counts per person when it is personal', async () => {
      const r = await plants(true);
      check(r, lee);
      expect(on(r, '2026-12-28', lee)).toEqual(['done', '2027-01-01']);
      expect(on(r, '2026-12-28', jo)).toEqual(['open', '2026-12-25']);
      reopenRoutine(r, jo);
      expect(readRoutine(r).entries).toHaveLength(1);
      changeRoutineGoal(r, { target: 1, unit: '', personal: false });
      expect(readRoutine(r).plan).toMatchObject({ ...last, personal: false });
      expect(on(r, '2026-12-28', jo)).toEqual(['done', '2027-01-01']);
      expect(() =>
        changeRoutineGoal(r, { target: 2, unit: '', personal: false }),
      ).toThrow('Invalid');
    });

    it('a task just done stays done when it switches, and can be unchecked', async () => {
      go('2026-12-22');
      const r = row();
      await r.set(repeat, [weekly], false);
      await r.set(repeatOn, '2026-12-27', false);
      go('2026-12-27');
      await r.set(status, [taskSchema.tags.Done], false);
      switchTo(r, last);
      expect(r.get(repeatOn)).toBeUndefined();
      expect(on(r, '2026-12-28')).toEqual(['done', '2027-01-03']);
      const { events } = readRoutine(r);
      switchTo(r, last);
      expect(readRoutine(r).events).toHaveLength(events.length);
      // A day in the week, from an older client, does not apply.
      await r.set(repeatOn, '2026-12-23', false);
      expect(on(r, '2026-12-28')).toEqual(['done', '2027-01-03']);
      expect(readRoutine(r).events).toHaveLength(events.length);
      reopenRoutine(r, jo);
      expect(on(r, '2026-12-28')).toEqual(['open', '2026-12-27']);
    });

    it('switches back to a plain calendar plan', async () => {
      const r = await plants();
      check(r);
      switchTo(r, calendar);
      expect(readRoutine(r).plan).not.toHaveProperty('from');
      expect(on(r, '2026-12-25')).toEqual(['open', '2026-12-27']);
      check(r);
      expect(on(r, '2026-12-27')).toEqual(['done', '2026-12-27']);
      expect(on(r, '2026-12-28')).toEqual(['open', '2027-01-03']);
    });

    it('keeps counting from the last time when only the interval changes', async () => {
      const r = await plants();
      check(r);
      await r.set(repeat, [taskSchema.intervals.monthly], false);
      expect(on(r, '2027-01-24')).toEqual(['done', '2027-01-25']);
      await r.set(repeat, [daily], false);
      expect(readRoutine(r).plan).not.toHaveProperty('from');
    });

    it('stays done when it stops repeating within the interval', async () => {
      const r = await plants();
      go('2026-12-27');
      await r.set(status, [taskSchema.tags.Done], false);
      go('2026-12-28');
      await r.set(status, [taskSchema.tags.Done], false);
      expect(r.get(completedAt)).toBe(at('2026-12-27'));
      r.remove(repeat);
      expect(r.get(status)).toEqual([taskSchema.tags.Done]);
      expect(r.get(completedAt)).toBe(at('2026-12-27'));
    });

    it('restores the kind of an earlier version', async () => {
      const r = await plants();
      vi.spyOn(r, 'save').mockResolvedValue(undefined as never);
      const version = {
        propvals: new Map(Object.entries(structuredClone(r.getPropVals()))),
      } as unknown as Version;
      switchTo(r, calendar);
      await r.setVersion(version);
      expect(readRoutine(r).plan?.from).toBe('last');
    });

    it.each([{ from: 'first' }, { from: null }, { target: 2 }, { unit: 'L' }])(
      'ignores a plan with %o',
      async changes => {
        const r = await plants();
        const { plan } = readRoutine(r);
        r.pushListItem(routineLog, { ...plan, id: 'bad', ...changes } as never);
        expect(readRoutine(r).plan).toEqual(plan);
      },
    );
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

describe('subtasks', () => {
  // Hours into the week of Monday 21 December 2026.
  const hour = (h: number) => new Date(2026, 11, 21, h).getTime();

  const key = (at: number) => {
    const date = new Date(at);

    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  };

  const [tue, wed, thu, fri] = [36, 60, 84, 108];
  const nextMonday = 180;
  const week = 168;
  const entry = (kind: 'check' | 'skip', h: number) => ({
    kind,
    id: `c${h}`,
    plan: 'p',
    agent: jo,
    at: hour(h),
    recordedAt: hour(h),
    amount: kind === 'check' ? 1 : 0,
  });

  function counted(
    goal: Partial<RoutinePlan>,
    entries: RoutineEvent[],
    undone: readonly number[],
    tick: number,
    at: number,
    agent = jo,
  ) {
    const log: RoutineEvent[] = [
      {
        kind: 'plan',
        id: 'p',
        at: hour(-200),
        rule: 'weekly',
        ...defaultGoal,
        ...goal,
      },
      ...entries,
      ...undone.map(h => ({
        kind: 'undo' as const,
        id: `u${h}`,
        agent: jo,
        at: hour(h + 1),
        entry: `c${h}`,
      })),
    ];
    const day = key(hour(at));
    const state = routineState('weekly', log, undefined, undefined);
    const plan = state.plan!;
    const progress = routineProgress(state.entries, plan, day, agent);

    return tickedThisRound(hour(tick), { plan, ...progress }, day);
  }

  // The same cases as `a_subtask_tick_counts_for_one_round_of_its_parent` in
  // lib/src/host/tasks.rs.
  it.each([
    // name, target, personal, checks, undone, tick, now, counts
    ['this week', 1, false, [], [], tue, wed, true],
    ['last week', 1, false, [], [], -12, wed, false],
    ['while done', 1, false, [wed], [], tue, thu, true],
    ['after done', 1, false, [wed], [], thu, fri, true],
    ['next week', 1, false, [wed], [], tue, nextMonday, false],
    ['first of two', 2, false, [wed], [], tue, thu, false],
    ['second of two', 2, false, [wed], [], thu, fri, true],
    ['both done', 2, false, [wed, fri], [], thu, fri + 1, true],
    ['round before', 2, false, [wed, fri], [], tue, fri + 1, false],
    ['undone', 2, false, [wed], [wed], tue, thu, true],
    ['checked twice', 1, false, [wed, wed + 1], [], tue, thu, true],
    ['personal', 2, true, [wed], [], tue, thu, true],
  ] as const)(
    'a tick counts for one round of its parent: %s',
    (_, target, personal, checks, undone, tick, at, counts) => {
      const entries = checks.map(h => entry('check', h));
      expect(counted({ target, personal }, entries, undone, tick, at)).toBe(
        counts,
      );
    },
  );

  it.each([
    // name, checks, skips, undone, tick, now, counts
    ['never done', [], [], [], -300, wed, true],
    ['while done', [wed], [], [], tue, nextMonday, true],
    ['after done', [wed], [], [], thu, nextMonday, true],
    ['open again', [wed], [], [], tue, 216, false],
    ['after done, open again', [wed], [], [], thu, 216, false],
    ['new round', [wed], [], [], 216, fri + week, true],
    ['overdue', [wed], [], [], thu + week, thu + 5 * week, true],
    ['overdue, not ticked', [wed], [], [], tue, thu + 5 * week, false],
    ['done late', [wed, 500], [], [], thu + week, 501, true],
    ['done late, round before', [wed, 500], [], [], thu, 501, false],
    ['done early', [wed, fri], [], [], thu, fri + 1, true],
    ['done early, round before', [wed, fri], [], [], tue, fri + 1, false],
    ['checked twice', [wed, wed + 1], [], [], tue, thu, true],
    ['undone', [wed], [], [wed], tue, thu, true],
    ['second undone', [wed, 280], [], [280], thu + week, 282, true],
    ['second undone, round before', [wed, 280], [], [280], tue, 282, false],
    ['skipped', [], [wed], [], tue, thu, true],
    ['skipped, open again', [], [wed], [], tue, 216, false],
    ['done after a skip', [280], [wed], [], thu, 281, false],
  ] as const)(
    'a tick counts for one round of an interval after the last time: %s',
    (_, checks, skips, undone, tick, at, counts) => {
      const entries = [
        ...checks.map(h => entry('check', h)),
        ...skips.map(h => entry('skip', h)),
      ];
      expect(counted({ from: 'last' }, entries, undone, tick, at)).toBe(counts);
    },
  );

  it('a personal interval has a round of its own for each person', () => {
    const goal = { from: 'last', personal: true } as const;
    const checks = [entry('check', wed)];
    expect(counted(goal, checks, [], tue, 216)).toBe(false);
    expect(counted(goal, checks, [], tue, 216, lee)).toBe(true);
  });

  it('needs a time under a repeating parent, and none under any other', async () => {
    const parent = row();
    await parent.set(repeat, [weekly], false);
    const subtask = row();
    await subtask.set(status, [taskSchema.tags.Done], false);
    subtask.remove(taskSchema.properties.completedAt);
    expect(subtaskIsDone(subtask, undefined, today)).toBe(true);
    expect(
      subtaskIsDone(subtask, currentRoutine(parent, today, jo), today),
    ).toBe(false);
    expect(
      tickedThisRound(undefined, currentRoutine(parent, today)!, today),
    ).toBe(false);
  });

  it('are the children with the class of the task row', () => {
    const columns = [status];
    expect(isSubtask(['atomic:row'], ['did:ad:row'], columns, undefined)).toBe(
      true,
    );
    // A comment's task, a chat log, a page in a page.
    expect(isSubtask([], ['atomic:row'], columns, undefined)).toBe(false);
    expect(isSubtask(['atomic:log'], ['atomic:row'], columns, undefined)).toBe(
      false,
    );
    expect(isSubtask(['atomic:page'], ['atomic:page'], [], undefined)).toBe(
      false,
    );
  });
});
