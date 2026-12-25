import type { Resource, Store } from '@tomic/react';

/**
 * A term everybody shares, such as the statuses of `task/v1`. Nobody edits it
 * from a table, not even an agent that happens to have the rights.
 */
export const isSharedTerm = (subject: string): boolean =>
  subject.startsWith('https://atomicdata.dev/');

/** Whether the user may change this property or tag itself. */
export async function isOwnTerm(
  store: Store,
  term: Resource,
): Promise<boolean> {
  if (isSharedTerm(term.subject)) return false;
  // Not saved yet: the seed of an option in the new-column dialog.
  if (term.new) return true;

  const [allowed] = await term.canWrite(store.getAgent()?.subject);

  return allowed;
}
