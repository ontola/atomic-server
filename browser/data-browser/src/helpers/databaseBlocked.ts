// Whether another tab holds this browser's local database and does not answer
// for it. Set by `initClientDb`, shown with the sync status.
let blocked = false;
const listeners = new Set<() => void>();

export function setDatabaseBlocked(next: boolean) {
  if (blocked === next) return;
  blocked = next;
  listeners.forEach(notify => notify());
}

export const isDatabaseBlocked = () => blocked;

export function onDatabaseBlockedChanged(notify: () => void) {
  listeners.add(notify);

  return () => listeners.delete(notify);
}
