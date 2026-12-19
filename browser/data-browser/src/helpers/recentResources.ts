import { canonicalizeScheme } from '@tomic/lib';
import {
  addRecentResource as addRecent,
  removeRecentResource as removeRecent,
} from '@tomic/resource-ui/helpers/recentResources';

export * from '@tomic/resource-ui/helpers/recentResources';

// Recents are unique per drive. Keep a separate, bounded window of opens
// across drives so revisits can break search ties without recording searches.
const MAX_OPENS = 100;
const opensKey = (agent: string) =>
  'resourceOpens:' + canonicalizeScheme(agent);

function readOpens(agent: string): string[] {
  try {
    const saved: unknown = JSON.parse(
      localStorage.getItem(opensKey(agent)) ?? '[]',
    );

    return Array.isArray(saved)
      ? saved.slice(0, MAX_OPENS).filter(id => typeof id === 'string')
      : [];
  } catch {
    return [];
  }
}

function writeOpens(agent: string, ids: string[]) {
  try {
    if (ids.length) localStorage.setItem(opensKey(agent), JSON.stringify(ids));
    else localStorage.removeItem(opensKey(agent));
  } catch {
    // History is optional when storage is blocked or full.
  }
}

export function clearResourceOpens(agent?: string) {
  if (agent) writeOpens(agent, []);
}

export function addRecentResource(
  agent: string | undefined,
  drive: string,
  subject: string,
) {
  addRecent(agent, drive, subject);
  if (!agent || /[?#]/.test(subject)) return;
  const id = canonicalizeScheme(subject);
  if (id === canonicalizeScheme(drive)) return;

  const opens = readOpens(agent);
  // Reloads, refetches and StrictMode must not count as another visit.
  if (opens[0] !== id) writeOpens(agent, [id, ...opens].slice(0, MAX_OPENS));
}

export function removeRecentResource(
  agent: string | undefined,
  drive: string,
  subject: string,
) {
  removeRecent(agent, drive, subject);
  if (!agent) return;
  const id = canonicalizeScheme(subject);
  const opens = readOpens(agent);
  if (opens.includes(id))
    writeOpens(
      agent,
      opens.filter(other => other !== id),
    );
}

/** Once-only opens leave the index's tie order alone. */
export function repeatedOpens(agent?: string): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  if (!agent) return counts;

  for (const id of readOpens(agent)) counts.set(id, (counts.get(id) ?? 0) + 1);
  for (const [id, count] of counts) if (count < 2) counts.delete(id);

  return counts;
}
