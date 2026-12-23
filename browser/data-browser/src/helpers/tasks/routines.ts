import {
  periodEnd,
  periodStart,
  routineProgress,
  localDateKey,
  type RoutineState,
  type RoutinePlan,
  type Frequency,
} from '@tomic/lib';

export function frequencyLabel(rule: Frequency) {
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

/** Walk only active calendar periods. Stopping or editing a routine closes
 * the old schedule. Never manufacture a missed day before it started. */
export function historyPeriods(
  state: RoutineState,
  today: string,
  person: string,
  limit = 8,
) {
  const periods: Array<
    ReturnType<typeof routineProgress> & {
      plan: RoutinePlan;
      start: string;
      end: string;
      current: boolean;
    }
  > = [];
  let until = today;

  for (const plan of state.events.toReversed()) {
    if (plan.kind !== 'plan' && plan.kind !== 'stop') continue;
    const since = localDateKey(new Date(plan.at));

    if (plan.kind === 'plan') {
      let day = until;

      while (day >= since && periods.length < limit) {
        const first = periodStart(plan.rule, day);
        const start = first < since ? since : first;
        const current = plan.id === state.plan?.id && day === today;
        const progress = routineProgress(state.entries, plan, day, person);

        // A schedule replaced on its first day has no empty period to report.
        if (
          current ||
          start !== until ||
          progress.items.length ||
          plan.id === state.plan?.id
        ) {
          periods.push({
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
