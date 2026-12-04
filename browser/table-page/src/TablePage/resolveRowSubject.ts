import type { RowSource } from './tablePageContext.js';

/** Resolve the same member/session mapping the grid renders. */
export async function resolveRowSubject(
  source: RowSource | undefined,
): Promise<string | undefined> {
  if (!source) return undefined;
  if (source.kind === 'session') return source.key;

  const { collection, index } = source;

  // A virtual row can outlive the collection count it was drawn against.
  // Reject that obsolete slot before invoking the SDK's strict index API.
  if (
    !Number.isInteger(index) ||
    index < 0 ||
    index >= collection.totalMembers
  ) {
    return undefined;
  }

  const subject = await collection.getMemberWithIndex(index);

  // A page load can finish after a refresh removed this slot as well.
  return index < collection.totalMembers ? subject : undefined;
}
