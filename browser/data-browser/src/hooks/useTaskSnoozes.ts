import { canonicalizeScheme } from '@tomic/lib';
import { localCalendarDate } from '@tomic/ui/helpers/dates/calendarDate';
import { isCalendarDate } from '@tomic/ui/helpers/dates/isCalendarDate';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useLocalStorage } from './useLocalStorage';

type Dates = Record<string, string>;

function activeDates(stored: Dates, today: string) {
  const active = new Map<string, string>();

  for (const [subject, date] of Object.entries(stored ?? {})) {
    if (subject && isCalendarDate(date) && date > today) {
      active.set(subject, date);
    }
  }

  return active;
}

/** Snoozing is private to the current agent on this device. The shared
 * task, its due date and the other assignees' lists stay untouched. */
export function useTaskSnoozes(me: string) {
  const agent = canonicalizeScheme(me);
  const [stored, setStored] = useLocalStorage<Dates>(
    `taskSnoozes:${agent}`,
    {},
  );
  const [today, setToday] = useState(() => localCalendarDate());

  // useLocalStorage's functional updater always reads the latest value.
  // An old menu must not write a new agent's dates under its previous key.
  const activeAgent = useRef(agent);
  useLayoutEffect(() => {
    activeAgent.current = agent;

    return () => {
      activeAgent.current = '';
    };
  }, [agent]);

  useEffect(() => {
    const refresh = () => setToday(localCalendarDate());
    // Local midnight can be 23 or 25 hours away on a clock-change day.
    const midnight = new Date().setHours(24, 0, 0, 0);
    const timer = window.setTimeout(refresh, midnight - Date.now());
    window.addEventListener('focus', refresh);

    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('focus', refresh);
    };
  }, [today]);

  const snoozes: ReadonlyMap<string, string> = useMemo(
    () => activeDates(agent ? stored : {}, today),
    [agent, stored, today],
  );
  const setSnooze = useCallback(
    (subject: string, until: string | undefined) => {
      if (!agent || !subject || activeAgent.current !== agent) return;
      const task = canonicalizeScheme(subject);
      const now = localCalendarDate();

      setStored(previous => {
        const next = activeDates(previous, now);
        if (isCalendarDate(until) && until > now) next.set(task, until);
        else next.delete(task);

        return Object.fromEntries(next);
      });
    },
    [agent, setStored],
  );

  return { snoozes, setSnooze, today };
}
