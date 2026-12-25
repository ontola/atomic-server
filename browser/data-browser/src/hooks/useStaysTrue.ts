import { useEffect, useState } from 'react';

/** True once `value` has been true for `ms` without a break, for a state that
 *  must not flash up when it is over in a moment. */
export function useStaysTrue(value: boolean, ms: number): boolean {
  const [settled, setSettled] = useState(false);

  useEffect(() => {
    if (!value) {
      setSettled(false);

      return;
    }

    const timer = setTimeout(() => setSettled(true), ms);

    return () => clearTimeout(timer);
  }, [value, ms]);

  return value && settled;
}
