import { useSyncExternalStore, type JSX } from 'react';
import { styled } from 'styled-components';
import { Button } from '@tomic/ui/components/Button';
import {
  isDatabaseBlocked,
  onDatabaseBlockedChanged,
} from '../helpers/databaseBlocked';
import { CARD_SUB_FONT, cardSurface } from './cardSurface';

/** Another tab holds the local database and does not answer. */
export function useDatabaseBlocked(): boolean {
  return useSyncExternalStore(
    onDatabaseBlockedChanged,
    isDatabaseBlocked,
    isDatabaseBlocked,
  );
}

/** Says so, and what to do. Gone as soon as the database answers. */
export function DatabaseBlockedNotice(): JSX.Element | null {
  const blocked = useDatabaseBlocked();

  if (!blocked) return null;

  return (
    <Notice role='alert' data-testid='database-blocked'>
      <strong>Another tab blocks your data</strong>
      <Text>
        This app is also open in another tab or window of this browser. That tab
        does not answer, so your drives cannot be shown or synced here. Close
        the other tabs of this app, then reload this page.
      </Text>
      <div>
        <Button onClick={() => window.location.reload()}>Reload</Button>
      </div>
    </Notice>
  );
}

const Notice = styled.div`
  ${cardSurface}
  flex-direction: column;
  align-items: stretch;
  gap: 0.5rem;
  text-align: start;
  border-color: ${p => p.theme.colors.warning};
  background: ${p => p.theme.colors.warning}14;
`;

const Text = styled.p`
  margin: 0;
  font-size: ${CARD_SUB_FONT};
`;
