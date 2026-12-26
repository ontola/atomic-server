import type { JSX } from 'react';
import styled from 'styled-components';
import { Dialog } from '../Dialog';
import { Button } from '../Button';

/**
 * Asked before someone signs out while no backup of their key was found: for
 * a guest signing out deletes the only copy of the identity and everything in
 * it. With an account the person may have saved the secret themselves.
 */
export function GuestSignOutConfirm({
  hasAccount = false,
  onSaveFirst,
  onConfirm,
  onCancel,
}: {
  hasAccount?: boolean;
  onSaveFirst: () => void;
  onConfirm: () => void;
  onCancel: () => void;
}): JSX.Element {
  return (
    <>
      <Dialog.Title>
        <h1>Sign out and lose your key?</h1>
      </Dialog.Title>
      <Dialog.Content>
        <p data-testid='guest-sign-out-warning'>
          {hasAccount
            ? 'This app cannot find a backup of your secret in your account. Only sign out if you saved your secret yourself. Without it, you lose access to this identity and its drives for good.'
            : 'Your key exists only on this device. If you sign out without saving it, you lose access to this identity and its drives for good.'}
        </p>
      </Dialog.Content>
      <Actions>
        <Button subtle onClick={onCancel}>
          Cancel
        </Button>
        <Button subtle alert onClick={onConfirm} data-test='sign-out-anyway'>
          Sign out anyway
        </Button>
        <Button onClick={onSaveFirst}>
          {hasAccount ? 'Back up my secret first' : 'Save my work first'}
        </Button>
      </Actions>
    </>
  );
}

/** Three buttons do not fit one row on a phone: wrap whole buttons, never their text. */
const Actions = styled(Dialog.Actions)`
  flex-wrap: wrap;
  row-gap: 0.75rem;

  button {
    white-space: nowrap;
  }
`;
