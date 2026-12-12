import type { DriveSyncStatus } from '@tomic/lib';
import { useLocale } from '../LocaleContext';

/** The Sync page and drive tooltips describe the same receipts. A successful
 * exchange does not imply a Vault backup or an empty queue. */
export function useDriveSyncLabels() {
  const { locale } = useLocale();
  const time = (timestamp: number) =>
    new Date(timestamp).toLocaleString(locale, {
      dateStyle: 'medium',
      timeStyle: 'short',
    });

  function backupFact(timestamp?: number | null) {
    return timestamp ? `Last Vault backup ${time(timestamp)}` : undefined;
  }

  function syncFacts(sync: DriveSyncStatus, embedded: boolean) {
    const { lastSuccessfulSync, pendingDirtyCount, blockedCount } = sync;
    const facts: string[] = [];

    if (sync.syncing) facts.push('Syncing…');
    else if (sync.error)
      facts.push(embedded ? 'Local sync failed' : 'Server sync failed');

    if (blockedCount)
      facts.push(
        blockedCount === 1
          ? `${blockedCount} change blocked`
          : `${blockedCount} changes blocked`,
      );

    if (pendingDirtyCount)
      facts.push(
        pendingDirtyCount === 1
          ? `${pendingDirtyCount} change pending`
          : `${pendingDirtyCount} changes pending`,
      );

    // Tauri's loopback node is part of this device, not another copy.
    if (lastSuccessfulSync) {
      const when = time(lastSuccessfulSync.timestamp);
      facts.push(
        embedded ? `Last local sync ${when}` : `Last server sync ${when}`,
      );
    } else if (!sync.syncing && !sync.error && !embedded) {
      facts.push('No server sync confirmed');
    }

    return facts;
  }

  return { syncFacts, backupFact };
}
