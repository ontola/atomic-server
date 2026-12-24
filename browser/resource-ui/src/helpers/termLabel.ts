import type { Store } from '@tomic/react';
import { sharedTermLabel } from './sharedTermLabel.js';

/** What a column or option is shown as: its shared label, else its own name. */
export function termLabel<T extends string | undefined>(
  subject: string,
  ownName: T,
): string | T {
  return sharedTermLabel(subject) ?? ownName;
}

/** The options that show `query`, so typing what is on screen finds it. */
export function termsShowing(
  store: Store,
  subjects: string[],
  query: string,
): string[] {
  const wanted = query.toLowerCase();

  return subjects.filter(subject =>
    termLabel(subject, store.getResourceLoading(subject).title)
      .toLowerCase()
      .includes(wanted),
  );
}
