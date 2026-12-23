import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { Resource } from './resource.js';
import { Store } from './store.js';
import { Agent } from './agent.js';
import { taskSchema } from './task-schema.js';
import {
  changeRoutineGoal,
  currentRoutine,
  readRoutine,
  recordRoutineAction,
  routineProgress,
  routineState,
  periodStart,
  taskIsDone,
} from './task-routines.js';

const { repeat, status } = taskSchema.properties;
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

describe('routine check-ins', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
  });
  afterEach(() => {
    vi.useRealTimers();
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
});
