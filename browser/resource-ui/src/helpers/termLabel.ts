import type { Store } from '@tomic/react';
import {
  optionOverrideOf,
  type OptionOverrides,
} from '../components/Tag/optionOverrides.js';
import { sharedTermLabel } from './sharedTermLabel.js';

/**
 * What a column or option is shown as: the name the table gave it, else its
 * shared label, else its own name.
 */
export function termLabel<T extends string | undefined>(
  subject: string,
  ownName: T,
  overrides: OptionOverrides = {},
): string | T {
  return (
    optionOverrideOf(overrides, subject)?.name ??
    sharedTermLabel(subject) ??
    ownName
  );
}

/** The options that show `query`, so typing what is on screen finds it. */
export function termsShowing(
  store: Store,
  subjects: string[],
  query: string,
  overrides?: OptionOverrides,
): string[] {
  const wanted = query.toLowerCase();

  return subjects.filter(subject =>
    termLabel(subject, store.getResourceLoading(subject).title, overrides)
      .toLowerCase()
      .includes(wanted),
  );
}
