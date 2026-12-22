import { isResourceDone, taskSchema } from '@tomic/lib';
import { localDateKey } from './myTasks';

export const frequencies = [
  'daily',
  'weekly',
  'monthly',
  'quarterly',
  'yearly',
] as const;
export type Frequency = (typeof frequencies)[number];

export function frequency(value: unknown): Frequency | undefined {
  const tag = Array.isArray(value) ? value[0] : value;

  // Also read the string values saved by the initial prototype.
  return frequencies.find(
    item => taskSchema.intervals[item] === tag || item === tag,
  );
}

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

/** Inclusive end of a shared calendar window. Work in civil dates so
 * switching clocks never changes the number of days in a week. */
export function periodEnd(repeat: Frequency, day: string) {
  const date = new Date(day + 'T12:00:00');
  const month = date.getMonth();

  switch (repeat) {
    case 'weekly':
      date.setDate(date.getDate() + ((7 - date.getDay()) % 7));
      break;
    case 'monthly':
      date.setMonth(month + 1, 0);
      break;
    case 'quarterly':
      date.setMonth(3 * (Math.floor(month / 3) + 1), 0);
      break;
    case 'yearly':
      date.setMonth(11, 31);
      break;
  }

  return localDateKey(date);
}

export function taskDone(
  completed: unknown,
  status: unknown,
  repeat: unknown,
  today: string,
) {
  const rule = frequency(repeat);
  if (!isResourceDone(completed, status)) return false;
  if (!rule) return true;

  return (
    typeof completed === 'number' &&
    Number.isFinite(completed) &&
    periodEnd(rule, localDateKey(new Date(completed))) ===
      periodEnd(rule, today)
  );
}
