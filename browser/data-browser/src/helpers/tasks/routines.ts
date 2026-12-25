import {
  periodEnd,
  periodStart,
  routineEntries,
  routineProgress,
  localDateKey,
  type RoutineState,
  type RoutinePlan,
  type Frequency,
} from '@tomic/lib';

export function frequencyLabel(rule: Frequency, from?: 'last') {
  if (from)
    switch (rule) {
      case 'weekly':
        return 'A week after the last time';
      case 'monthly':
        return 'A month after the last time';
      case 'quarterly':
        return 'Three months after the last time';
      case 'yearly':
        return 'A year after the last time';
    }

  switch (rule) {
    case 'daily':
      return 'Daily';
    case 'weekly':
      return 'Weekly';
    case 'monthly':
      return 'Monthly';
    case 'quarterly':
      return 'Quarterly';
    case 'yearly':
      return 'Yearly';
  }
}

/** Civil days, so a clock change costs none. */
function daysBetween(from: number, to: number) {
  const [a, b] = [from, to].map(at => {
    const date = new Date(at);

    return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  });

  return (b - a) / 86_400_000;
}

/** Walk only active calendar periods. Stopping or editing a routine closes
 * the old schedule. Never manufacture a missed day before it started. An
 * interval after the last time has no periods to miss, only what was logged. */
export function historyPeriods(
  state: RoutineState,
  today: string,
  person: string,
  limit = 8,
) {
  const periods: Array<
    Omit<ReturnType<typeof routineProgress>, 'due' | 'completedAt'> & {
      id: string;
      /** Days since the time before, for an interval after the last time. */
      after?: number;
      plan: RoutinePlan;
      start: string;
      end: string;
      current: boolean;
    }
  > = [];
  const starts = state.events.filter(e => e.kind === 'start');
  let until = today;

  for (const plan of state.events.toReversed()) {
    if (plan.kind !== 'plan' && plan.kind !== 'stop') continue;
    const since = localDateKey(new Date(plan.at));

    if (plan.kind === 'plan' && plan.from === 'last') {
      const own = routineEntries(state.entries, plan, person);

      for (let i = own.length - 1; i >= 0 && periods.length < limit; i--) {
        const entry = own[i];
        if (entry.plan !== plan.id) continue;
        const day = localDateKey(new Date(entry.at));
        periods.push({
          id: entry.id,
          plan,
          start: day,
          end: day,
          after: i ? daysBetween(own[i - 1].at, entry.at) : undefined,
          current: false,
          items: [entry],
          amount: entry.amount,
          done: entry.kind === 'check',
          skipped: entry.kind === 'skip',
        });
      }
    } else if (plan.kind === 'plan') {
      let day = until;

      while (day >= since && periods.length < limit) {
        const first = periodStart(plan.rule, day);
        const start = first < since ? since : first;
        const current = plan.id === state.plan?.id && day === today;
        const progress = routineProgress(state.entries, plan, day, person);

        // Use the deadline in force at the time, so moving a routine to next
        // week cannot invent a miss or erase a previous one.
        const firstDue = starts.findLast(
          e => localDateKey(new Date(e.at)) <= day,
        )?.first;
        const scheduled = !firstDue || day >= firstDue;

        // A schedule replaced on its first day has no empty period to report.
        if (
          progress.items.length ||
          (scheduled &&
            (current || start !== until || plan.id === state.plan?.id))
        ) {
          periods.push({
            id: plan.id + start,
            plan,
            start,
            end: current ? periodEnd(plan.rule, day) : day,
            current,
            ...progress,
          });
        }

        const previous = new Date(first + 'T12:00:00');
        previous.setDate(previous.getDate() - 1);
        day = localDateKey(previous);
      }
    }

    if (periods.length >= limit) break;
    until = since;
  }

  return periods;
}
