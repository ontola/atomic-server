import { localCalendarDate } from '@tomic/ui/helpers/dates/calendarDate';
import { useEffect, useState } from 'react';

/** Today's local calendar date, including after a night in sleep mode. */
export function useToday(): string {
  const [today, setToday] = useState(() => localCalendarDate());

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

  return today;
}
