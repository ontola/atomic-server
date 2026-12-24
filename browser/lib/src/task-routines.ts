import type { Resource } from './resource.js';
import {
  frequency,
  frequencies,
  periodEnd,
  localDateKey,
  type Frequency,
  isResourceDone,
  taskSchema,
} from './task-schema.js';
import { canonicalizeScheme } from './subject.js';
import { randomUUID } from './uuid.js';

const props = taskSchema.properties;

export function periodStart(repeat: Frequency, day: string) {
  const date = new Date(day + 'T12:00:00');

  switch (repeat) {
    case 'weekly':
      date.setDate(date.getDate() - ((date.getDay() + 6) % 7));
      break;
    case 'monthly':
      date.setDate(1);
      break;
    case 'quarterly':
      date.setMonth(3 * Math.floor(date.getMonth() / 3), 1);
      break;
    case 'yearly':
      date.setMonth(0, 1);
      break;
  }

  return localDateKey(date);
}

/** Due within the current calendar period. A specific date sets the first
 * deadline and its weekday or position in the cycle. Changing only the
 * deadline leaves the period boundaries and earned progress intact. */
export function routineDue(rule: Frequency, today: string, repeatOn?: unknown) {
  if (rule === 'daily' || typeof repeatOn !== 'string')
    return periodEnd(rule, today);
  const anchor = new Date(repeatOn + 'T12:00:00');
  if (localDateKey(anchor) !== repeatOn) return periodEnd(rule, today);
  if (repeatOn > today) return repeatOn;

  const date = new Date(periodStart(rule, today) + 'T12:00:00');

  if (rule === 'weekly') {
    date.setDate(date.getDate() + ((anchor.getDay() + 6) % 7));
  } else {
    // Clamp a 31st or leap day without losing the original day next time.
    const months = { monthly: 1, quarterly: 3, yearly: 12 }[rule];
    date.setMonth(date.getMonth() + (anchor.getMonth() % months) + 1, 0);
    date.setDate(Math.min(anchor.getDate(), date.getDate()));
  }

  return localDateKey(date);
}

export type RoutineGoal = { target: number; unit: string; personal: boolean };
export const defaultGoal: RoutineGoal = {
  target: 1,
  unit: '',
  personal: false,
};
export type RoutinePlan = RoutineGoal & {
  kind: 'plan';
  id: string;
  at: number;
  rule: Frequency;
};
export type RoutineEntry = {
  kind: 'check' | 'skip';
  id: string;
  plan: string;
  agent: string;
  /** When the work happened. The recording time is retained for late entries. */
  at: number;
  recordedAt: number;
  amount: number;
};
type Correction = {
  kind: 'undo';
  id: string;
  at: number;
  agent: string;
  entry: string;
};
type FirstPeriod = { kind: 'start'; id: string; at: number; first: string };
type Stop = { kind: 'stop'; id: string; at: number };

export type RoutineEvent =
  | RoutinePlan
  | RoutineEntry
  | Correction
  | FirstPeriod
  | Stop;

export function validGoal(goal: RoutineGoal) {
  return (
    typeof goal.personal === 'boolean' &&
    typeof goal.unit === 'string' &&
    goal.unit.length <= 24 &&
    Number.isFinite(goal.target) &&
    goal.target > 0 &&
    (goal.unit.trim() !== '' || Number.isSafeInteger(goal.target))
  );
}

function validTime(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    value > 0 &&
    Number.isFinite(new Date(value).getTime())
  );
}

function isEvent(value: unknown): value is RoutineEvent {
  if (!value || typeof value !== 'object') return false;
  const e = value as RoutineEvent;
  if (typeof e.id !== 'string' || !e.id || !validTime(e.at)) return false;

  switch (e.kind) {
    case 'plan':
      return frequencies.includes(e.rule) && validGoal(e);
    case 'start':
      return (
        typeof e.first === 'string' &&
        localDateKey(new Date(e.first + 'T12:00:00')) === e.first
      );
    case 'stop':
      return true;
    case 'undo':
      return typeof e.entry === 'string' && typeof e.agent === 'string';
    case 'skip':
    case 'check':
      return (
        typeof e.plan === 'string' &&
        typeof e.agent === 'string' &&
        validTime(e.recordedAt) &&
        Number.isFinite(e.amount) &&
        (e.kind === 'skip' ? e.amount === 0 : e.amount > 0)
      );
    default:
      return false;
  }
}

/** A log is part of the task. Appending to one existing Loro list preserves
 * concurrent contributions. The order of plan edits, not clients' clocks,
 * determines which config is active. Undo refers to one immutable entry. */
export function routineEvents(raw: unknown): RoutineEvent[] {
  const seen = new Set<string>();

  // A list rewritten on two devices keeps both copies of an entry.
  return Array.isArray(raw)
    ? raw.filter(isEvent).filter(e => !seen.has(e.id) && seen.add(e.id))
    : [];
}

export function routineState(
  rule: Frequency | undefined,
  raw: unknown,
  completedAt: unknown,
  status: unknown,
  now = Date.now(),
) {
  const events = routineEvents(raw);
  const last = events.findLast(e => e.kind === 'plan' || e.kind === 'stop');
  let plan = last?.kind === 'plan' && last.rule === rule ? last : undefined;

  if (rule && !plan) {
    // A routine from before logs carries at most one known timestamp. Its
    // assignee is not necessarily the person who checked it off.
    const dated =
      !last && validTime(completedAt) && isResourceDone(completedAt, status)
        ? completedAt
        : undefined;
    plan = {
      kind: 'plan',
      ...defaultGoal,
      // Derived, so every read and device agrees. The log may already hold
      // `initial-weekly` from before an older client changed the interval.
      id: ['initial', rule, ...(last ? [last.id] : [])].join('-'),
      at: dated ?? now,
      rule,
    };
    events.push(plan);
    if (dated)
      events.push({
        kind: 'check',
        id: 'legacy',
        agent: '',
        plan: plan.id,
        at: dated,
        recordedAt: dated,
        amount: 1,
      });
  }

  const removed = new Set(
    events.flatMap(e => (e.kind === 'undo' ? [e.entry] : [])),
  );
  const entries = events.filter(
    (e): e is RoutineEntry =>
      (e.kind === 'check' || e.kind === 'skip') && !removed.has(e.id),
  );

  return { events, plan, entries };
}

export type RoutineState = ReturnType<typeof routineState>;

export function readRoutine(resource: Resource) {
  return routineState(
    frequency(resource.get(props.repeat)),
    resource.get(props.routineLog),
    resource.get(props.completedAt),
    resource.get(props.status),
  );
}

/** The same saved checks drive both the current row and historical periods. */
export function routineProgress(
  entries: readonly RoutineEntry[],
  plan: RoutinePlan,
  day: string,
  agent?: string,
) {
  const end = periodEnd(plan.rule, day);
  const items = entries
    .filter(
      e =>
        e.plan === plan.id &&
        (!plan.personal ||
          (!!agent &&
            canonicalizeScheme(e.agent) === canonicalizeScheme(agent))) &&
        periodEnd(plan.rule, localDateKey(new Date(e.at))) === end,
    )
    .sort((a, b) => a.at - b.at);
  const amount = Number(
    items.reduce((sum, e) => sum + e.amount, 0).toPrecision(12),
  );
  const done = amount >= plan.target;
  const skipped = !done && items.at(-1)?.kind === 'skip';

  return {
    items,
    amount,
    done,
    skipped,
    completedAt: done ? items.findLast(e => e.kind === 'check')?.at : undefined,
  };
}

export function currentRoutine(
  resource: Resource,
  day: string,
  agent?: string,
) {
  if (!frequency(resource.get(props.repeat))) return;
  const { plan, entries } = readRoutine(resource);
  if (!plan) return;

  return { plan, ...routineProgress(entries, plan, day, agent) };
}

export function taskIsDone(resource: Resource, day: string, agent?: string) {
  return (
    currentRoutine(resource, day, agent)?.done ??
    isResourceDone(resource.get(props.completedAt), resource.get(props.status))
  );
}

// A legacy row gets its initial plan and unattributed check on its first edit.
function persistInitial(resource: Resource, state: RoutineState) {
  const count = routineEvents(resource.get(props.routineLog)).length;
  for (const entry of state.events.slice(count))
    resource.pushListItem(props.routineLog, entry);
}

export function changeRoutineGoal(resource: Resource, goal: RoutineGoal) {
  const state = readRoutine(resource);
  if (!state.plan || !validGoal(goal)) throw new Error('Invalid routine goal');
  const { rule, target, unit, personal } = state.plan;
  if (
    goal.target === target &&
    goal.unit === unit &&
    goal.personal === personal
  )
    return;
  persistInitial(resource, state);
  resource.pushListItem(props.routineLog, {
    kind: 'plan',
    id: randomUUID(),
    at: Date.now(),
    rule,
    ...goal,
  });
}

/** Remember when an edit moves the first deadline across a period boundary.
 * Otherwise a future start would turn the intervening weeks into missed weeks.
 * Keep the plan and all its check-ins, including work logged ahead of time. */
export function recordFirstPeriod(resource: Resource, next: unknown) {
  const rule = frequency(resource.get(props.repeat));
  if (!rule) return;
  const today = localDateKey(new Date());
  const first = periodStart(rule, routineDue(rule, today, next));
  const previous = periodStart(
    rule,
    routineDue(rule, today, resource.get(props.repeatOn)),
  );
  if (first === previous) return;

  const state = readRoutine(resource);
  persistInitial(resource, state);
  resource.pushListItem(props.routineLog, {
    kind: 'start',
    id: randomUUID(),
    at: Date.now(),
    first,
  });
}

/** Called only for local edits to the repeat property, including grid edits.
 * Start the list before sharing the task, even if nobody checks in yet. */
export function recordSchedule(
  resource: Resource,
  previous: unknown,
  next: unknown,
  goal?: RoutineGoal,
) {
  const rule = frequency(next);
  const old = frequency(previous);
  if (rule === old) return;
  if (old && resource.get(props.repeatOn)) resource.remove(props.repeatOn);
  const state = routineState(
    old,
    resource.get(props.routineLog),
    resource.get(props.completedAt),
    resource.get(props.status),
  );
  persistInitial(resource, state);
  const { target, unit, personal } = goal ?? state.plan ?? defaultGoal;
  const id = randomUUID(),
    at = Date.now();
  resource.pushListItem(
    props.routineLog,
    rule
      ? { kind: 'plan', id, at, rule, target, unit, personal }
      : { kind: 'stop', id, at },
  );
}

export type RoutineAction =
  | { kind: 'check'; amount: number; at?: number }
  | { kind: 'skip'; at?: number }
  | { kind: 'undo'; entry: string };

/** Mutate the pending edit. The caller saves once with the workflow projection. */
export function recordRoutineAction(
  resource: Resource,
  agent: string,
  action: RoutineAction,
) {
  const state = readRoutine(resource);
  const { plan, entries } = state;
  if (!plan || !agent)
    throw new Error('A routine and a signed-in agent are required');
  const now = Date.now();
  const id = randomUUID();
  let event: RoutineEvent;

  if (action.kind === 'undo') {
    const entry = entries.find(e => e.id === action.entry);
    if (
      !entry ||
      entry.plan !== plan.id ||
      (plan.personal &&
        canonicalizeScheme(entry.agent) !== canonicalizeScheme(agent))
    )
      return;
    event = { kind: 'undo', agent, id, entry: entry.id, at: now };
  } else {
    const at = action.at ?? now;
    const day = localDateKey(new Date(at));
    if (!validTime(at) || at > now || day < localDateKey(new Date(plan.at)))
      throw new Error('Choose a time within this schedule');
    const progress = routineProgress(entries, plan, day, agent);
    if (progress.done || (action.kind === 'skip' && progress.skipped)) return;
    const amount = action.kind === 'skip' ? 0 : action.amount;
    if (
      action.kind === 'check' &&
      (!Number.isFinite(amount) || amount <= 0 || (!plan.unit && amount !== 1))
    )
      throw new Error('Invalid check-in amount');
    event = {
      kind: action.kind,
      agent,
      id,
      plan: plan.id,
      at,
      recordedAt: now,
      amount,
    };
  }

  persistInitial(resource, state);
  resource.pushListItem(props.routineLog, event);
}

/** Undo the latest checks until this period is open again. Two people can have
 * checked the same task before their devices synced. */
export function reopenRoutine(resource: Resource, agent: string) {
  const day = localDateKey(new Date());
  const progress = currentRoutine(resource, day, agent);
  if (!progress?.done) return;

  for (const { id, kind } of progress.items.toReversed()) {
    if (kind !== 'check') continue;
    recordRoutineAction(resource, agent, { kind: 'undo', entry: id });
    if (!currentRoutine(resource, day, agent)?.done) return;
  }
}

/** Status column edits on a regular shared chore are also check-ins. A
 * global status cannot stand in for one person's individual progress or a
 * measured quantity. Those are entered from the task controls. */
export function recordRoutineStatus(
  resource: Resource,
  agent: string,
  closed: boolean,
) {
  const progress = currentRoutine(resource, localDateKey(new Date()), agent);
  if (
    !progress ||
    progress.plan.personal ||
    progress.plan.target !== 1 ||
    progress.plan.unit
  )
    return;

  if (closed && !progress.done) {
    recordRoutineAction(resource, agent, { kind: 'check', amount: 1 });
  } else if (!closed) {
    reopenRoutine(resource, agent);
  }
}

/** A routine's goal and the check-ins of this period. */
export type RoutineRound = {
  plan: RoutinePlan;
  items: readonly RoutineEntry[];
};

/** Whether a subtask's tick belongs to the round its repeating parent is in.
 * A round begins with the calendar period or after the latest check-in,
 * whichever is later. While the parent is done, the round is the one that got
 * it there, so its ticks stay visible until the parent opens again. */
export function tickedThisRound(
  at: unknown,
  { plan, items }: RoutineRound,
  day: string,
) {
  if (!validTime(at)) return false;
  let start = 0;
  let amount = 0;

  // One person's own check-ins say nothing about a shared subtask.
  for (const entry of plan.personal ? [] : items) {
    if (entry.kind !== 'check') continue;
    amount = Number((amount + entry.amount).toPrecision(12));
    if (amount >= plan.target) break;
    start = entry.at;
  }

  return (
    at > start &&
    periodEnd(plan.rule, localDateKey(new Date(at))) ===
      periodEnd(plan.rule, day)
  );
}

/** {@link taskIsDone} for a subtask. `round` is the {@link currentRoutine} of
 * its parent, if that repeats: a tick then counts for one round. A subtask that
 * repeats itself follows its own schedule. */
export function subtaskIsDone(
  subtask: Resource,
  round: RoutineRound | undefined,
  day: string,
  agent?: string,
) {
  return (
    taskIsDone(subtask, day, agent) &&
    (!round ||
      !!frequency(subtask.get(props.repeat)) ||
      tickedThisRound(subtask.get(props.completedAt), round, day))
  );
}
