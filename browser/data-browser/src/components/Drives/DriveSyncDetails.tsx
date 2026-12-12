import { styled } from 'styled-components';
import { useLocale } from '../LocaleContext';
import type { DriveEntry } from './DriveRow';

/** A completed exchange and a Vault backup are separate receipts. Neither
 * implies the other happened, or that there are no edits still in flight. */
export function DriveSyncDetails({ entry }: { entry: DriveEntry }) {
  const { locale } = useLocale();
  const { sync, embedded, lastBackupAt } = entry;
  const { lastSuccessfulSync, pendingDirtyCount, blockedCount } = sync ?? {};
  const time = (timestamp: number) =>
    new Date(timestamp).toLocaleString(locale, {
      dateStyle: 'medium',
      timeStyle: 'short',
    });

  const facts: string[] = [];

  if (sync?.syncing) facts.push('Syncing…');
  else if (sync?.error)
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
  } else if (
    sync &&
    !sync.syncing &&
    !sync.error &&
    !embedded &&
    !entry.unavailable
  ) {
    facts.push('No server sync confirmed');
  }

  if (lastBackupAt) facts.push(`Last Vault backup ${time(lastBackupAt)}`);

  return facts.length ? (
    <Details>
      {facts.map(fact => (
        <span key={fact}>{fact}</span>
      ))}
    </Details>
  ) : null;
}

const Details = styled.span`
  display: flex;
  flex-wrap: wrap;
  gap: 0.1rem 1rem;
  font-size: 0.75rem;
  font-weight: normal;
  text-wrap: pretty;
  overflow-wrap: anywhere;
  line-height: 1.4;
  color: var(--menu-item-fg, ${p => p.theme.colors.textLight});
`;
