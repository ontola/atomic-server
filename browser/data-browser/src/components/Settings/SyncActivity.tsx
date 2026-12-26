import { useState, type JSX } from 'react';
import { core, useStore, type Store } from '@tomic/react';
import { styled } from 'styled-components';
import { Button } from '@tomic/ui/components/Button';
import { DATABASE_HELD_ERROR_NAME } from '@tomic/lib';
import { driveDisplayName } from '../../helpers/driveDisplayName';
import type { TransferFailure } from '../../helpers/driveTransfers';
import { VaultTimeoutError } from '../../helpers/managed/vault';
import { useStaysTrue } from '../../hooks/useStaysTrue';
import { CARD_SUB_FONT, cardSurface } from '../cardSurface';
import { DatabaseBlockedNotice } from '../DatabaseBlockedNotice';
import { ProgressBar } from '../ProgressBar';
import { useSyncActivity } from '../SideBar/syncStatus';
import { SyncStatus } from '../SideBar/SyncStatusLink';

/** An ordinary sync with a server is over sooner than this block can be read. */
const SHOW_AFTER_MS = 500;

/** What is syncing right now and what went wrong, at the top of the Sync page. */
export function SyncActivity(): JSX.Element | null {
  const store = useStore();
  const activity = useSyncActivity();
  const { total, fraction, storing, current } = activity;
  const blocked = activity.state === 'blocked';
  // Nothing can be restored then, and the notice says what to do.
  const failed = blocked ? [] : activity.failed;
  const syncing = useStaysTrue(!blocked && total > 0, SHOW_AFTER_MS);

  if (!blocked && !syncing && !failed.length) return null;

  const name = current && nameOf(store, current);

  return (
    <Stack data-testid='sync-activity'>
      {blocked && <DatabaseBlockedNotice />}
      {syncing && (
        <Block>
          <Status role='status'>
            <SyncStatus />
          </Status>
          <Bar>
            <ProgressBar
              label='Sync progress'
              value={
                fraction === undefined ? undefined : Math.round(fraction * 100)
              }
            />
          </Bar>
          {name && (
            <Text>
              {storing
                ? `${name} is downloaded and is being stored on this device.`
                : `Now syncing: ${name}`}
            </Text>
          )}
        </Block>
      )}
      {failed.map(failure => (
        <FailedDrive
          key={failure.drive ?? ''}
          failure={failure}
          name={
            failure.drive && nameOf(store, { ...failure, drive: failure.drive })
          }
        />
      ))}
    </Stack>
  );
}

function FailedDrive({
  failure,
  name,
}: {
  failure: TransferFailure;
  name: string | undefined;
}): JSX.Element {
  const [retrying, setRetrying] = useState(false);

  const retry = () => {
    setRetrying(true);
    void failure
      .retry()
      .catch(() => undefined)
      .then(() => setRetrying(false));
  };

  return (
    <Block $warn role='alert' data-testid='sync-failed'>
      <strong>
        {name
          ? `${name} could not be restored`
          : 'Your other drives could not be looked up'}
      </strong>
      <Text>{describeFailure(failure.error)}</Text>
      <div>
        <Button onClick={retry} disabled={retrying}>
          {retrying ? 'Trying again…' : 'Try again'}
        </Button>
      </div>
    </Block>
  );
}

function describeFailure(error: Error): string {
  if (
    error.name === DATABASE_HELD_ERROR_NAME ||
    /ClientDb|local database/.test(error.message)
  )
    return 'The storage of this browser did not answer. Close other tabs of this app, then try again.';

  // `fetch` throws a TypeError when it gets no answer at all.
  if (
    !navigator.onLine ||
    error instanceof TypeError ||
    error instanceof VaultTimeoutError
  )
    return 'Cloud Vault could not be reached. Check your internet connection, then try again.';

  return 'Something went wrong while it was being restored. Your backup is still in Cloud Vault.';
}

/** Never fetches: a drive that is still on its way has no resource to ask. */
function nameOf(
  store: Store,
  { drive, name }: { drive: string; name?: string },
): string {
  const known = store.resources
    .get(store.normalizeSubject(drive))
    ?.get(core.properties.name);

  return driveDisplayName(
    name ?? (typeof known === 'string' ? known : undefined),
    drive,
  );
}

const Stack = styled.div`
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
  margin-bottom: 1.5rem;
`;

const Block = styled.div<{ $warn?: boolean }>`
  ${cardSurface}
  flex-direction: column;
  align-items: stretch;
  gap: 0.5rem;
  ${p =>
    p.$warn
      ? `border-color: ${p.theme.colors.warning}; background: ${p.theme.colors.warning}14;`
      : ''}
`;

const Status = styled.strong`
  display: flex;
  align-items: center;
  gap: 0.4rem;
`;

const Bar = styled.div`
  display: flex;
`;

const Text = styled.p`
  margin: 0;
  font-size: ${CARD_SUB_FONT};
  color: ${p => p.theme.colors.textLight};
  overflow-wrap: anywhere;
`;
