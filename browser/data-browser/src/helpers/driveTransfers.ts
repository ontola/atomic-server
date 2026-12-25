import { canonicalizeScheme } from '@tomic/lib';

// Desktop pairing and Cloud Vault restore run outside the store's WebSocket.
// Several devices can transfer the same drive at once.
const active = new Set<{ agent?: string; drive: string }>();
const listeners = new Set<() => void>();

export function startDriveTransfer(agent: string | undefined, drive: string) {
  const transfer = { agent, drive: canonicalizeScheme(drive) };
  active.add(transfer);
  listeners.forEach(notify => notify());

  return () => {
    active.delete(transfer);
    listeners.forEach(notify => notify());
  };
}

export function onDriveTransfersChanged(notify: () => void) {
  listeners.add(notify);

  return () => listeners.delete(notify);
}

export function hasDriveTransfer(agent: string | undefined, drive?: string) {
  for (const transfer of active) {
    if (
      transfer.agent === agent &&
      (!drive || transfer.drive === canonicalizeScheme(drive))
    )
      return true;
  }

  return false;
}
