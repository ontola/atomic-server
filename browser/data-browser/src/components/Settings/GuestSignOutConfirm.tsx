import type { JSX } from "react";
import styled from "styled-components";
import { Dialog } from "../Dialog";
import { Button } from "../Button";

/**
 * Asked before a guest signs out: their key exists only on this device, so
 * signing out deletes the only copy of the identity and everything in it.
 */
export function GuestSignOutConfirm({
  onSaveFirst,
  onConfirm,
  onCancel,
}: {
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
        <p data-testid="guest-sign-out-warning">
          Your key exists only on this device. If you sign out without saving
          it, you lose access to this identity and its drives for good.
        </p>
      </Dialog.Content>
      <Actions>
        <Button subtle onClick={onCancel}>
          Cancel
        </Button>
        <Button subtle alert onClick={onConfirm} data-test="sign-out-anyway">
          Sign out anyway
        </Button>
        <Button onClick={onSaveFirst}>Save my work first</Button>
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
