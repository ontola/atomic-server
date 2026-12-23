import { useSyncExternalStore } from 'react';
import { localCalendarDate } from '../helpers/dates/calendarDate.js';

// Every row of a long list can ask for today, so they share one timer.
const listeners = new Set<() => void>();
let timer: number | undefined;

function notify() {
  schedule();
  for (const listener of listeners) listener();
}

function schedule() {
  window.clearTimeout(timer);
  // Local midnight can be 23 or 25 hours away on a clock-change day.
  const midnight = new Date().setHours(24, 0, 0, 0);
  timer = window.setTimeout(notify, midnight - Date.now());
}

function subscribe(listener: () => void) {
  if (listeners.size === 0) {
    schedule();
    window.addEventListener('focus', notify);
  }

  listeners.add(listener);

  return () => {
    listeners.delete(listener);

    if (listeners.size === 0) {
      window.clearTimeout(timer);
      window.removeEventListener('focus', notify);
    }
  };
}

const today = () => localCalendarDate();

/** Today's local calendar date, including after a night in sleep mode. */
export function useToday(): string {
  return useSyncExternalStore(subscribe, today);
}
