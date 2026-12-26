// @wc-ignore-file

/** What `{{date}}` in a system prompt becomes. The day only: a local model reads
 *  its whole prompt again from the first character that changed. */
export function promptDate(now: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  const day = now.toLocaleDateString('en-US', { weekday: 'long' });

  return `${day} ${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
}
