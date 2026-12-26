/**
 * Formats a millisecond span as a running clock, e.g. `0:04:07`. A span that
 * ends before it starts keeps its sign (`-1:00:00`): a total subtracts it, and
 * showing it as zero would hide the mistake in the dates.
 */
export function formatClock(ms: number): string {
  const totalSeconds = Math.floor(Math.abs(ms) / 1000);
  const sign = ms < 0 && totalSeconds > 0 ? '-' : '';
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  return `${sign}${hours}:${String(minutes).padStart(2, '0')}:${String(
    seconds,
  ).padStart(2, '0')}`;
}
