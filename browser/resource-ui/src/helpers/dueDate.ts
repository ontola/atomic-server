/** A due date as `YYYY-MM-DD`, or undefined when it is not a date. */
export function dueDateKey(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;

  const key = value.slice(0, 10);

  return /^\d{4}-\d{2}-\d{2}$/.test(key) ? key : undefined;
}

/** `2026-12-12` as the reader's short date (`12 Dec`), with the year when it
 * is not this year (`31 Mar 2028`). */
export function formatDueDate(key: string, now = new Date()): string {
  const [y, m, d] = key.split('-').map(Number);

  return new Date(y, m - 1, d).toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    year: y === now.getFullYear() ? undefined : 'numeric',
  });
}
