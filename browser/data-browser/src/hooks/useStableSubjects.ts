import { useMemo } from 'react';

/** Keep useResources subscriptions when a computed list has the same contents. */
export function useStableSubjects(subjects: string[]): string[] {
  const key = JSON.stringify(subjects);

  return useMemo(() => JSON.parse(key), [key]);
}
