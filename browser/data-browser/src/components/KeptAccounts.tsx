import { useState, type JSX } from 'react';
import { styled } from 'styled-components';
import { FaPlus, FaXmark } from 'react-icons/fa6';
import { useStore } from '@tomic/react';
import { Button } from '@tomic/ui/components/Button';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { Column, Row } from '@tomic/ui/components/Row';
import { AvatarImg } from '@tomic/resource-ui/components/AvatarImg';
import {
  ConfirmationDialog,
  ConfirmationDialogTheme,
} from '@tomic/resource-ui/components/ConfirmationDialog';
import { colorForAgent } from './Presence/AgentAvatar';
import {
  fallbackAccountName,
  pickAccountAddress,
} from './SideBar/accountRowName';
import type { PreviousIdentity } from '../helpers/agentStorage';
import { mayBeOnlyCopy, removeAccount } from '../helpers/accountSwitch';
import { shortDid } from '../helpers/managed/reconcile';
import { useKeptAccounts } from '../hooks/useKeptAccounts';

const addressOf = ({ details }: PreviousIdentity) =>
  pickAccountAddress(details?.address, details?.binding?.owner_email);

export function keptAccountName(account: PreviousIdentity): string {
  return (
    account.details?.name ??
    fallbackAccountName({
      loading: false,
      hasAccount: undefined,
      linked: !!account.details?.binding,
      email: addressOf(account),
    })
  );
}

/** Its address, or its id when there is none to tell two of them apart. */
export function keptAccountDetail(account: PreviousIdentity): string {
  const address = addressOf(account);

  return address && address !== keptAccountName(account)
    ? address
    : shortDid(account.subject);
}

/**
 * The avatar of an account that is not in use: from what was kept with it,
 * since its profile cannot be read as somebody else.
 */
export function KeptAccountAvatar({
  account,
  size,
}: {
  account: PreviousIdentity;
  size: string;
}): JSX.Element {
  const { picture, emoji } = account.details ?? {};

  return (
    <Circle
      $size={size}
      $color={picture || emoji ? undefined : colorForAgent(account.subject)}
      $scale={emoji ? 0.8 : 0.5}
      aria-hidden
    >
      {picture ? (
        <AvatarImg src={picture} alt='' />
      ) : (
        (emoji ?? keptAccountName(account).charAt(0).toUpperCase())
      )}
    </Circle>
  );
}

/** The accounts kept on this device: one click opens one. Renders nothing
 * when there are none and nothing went wrong. */
export function KeptAccountList({
  disabled,
}: {
  disabled?: boolean;
}): JSX.Element | null {
  const store = useStore();
  const { accounts, busy, failed, switchTo, add } = useKeptAccounts();
  const [removing, setRemoving] = useState<PreviousIdentity>();
  const [removeFailed, setRemoveFailed] = useState(false);
  const signedIn = !!store.getAgent();

  const confirmRemove = (account: PreviousIdentity) => {
    setRemoveFailed(false);
    removeAccount(account).catch(() => setRemoveFailed(true));
  };

  return (
    <>
      {accounts.map(account => {
        const name = keptAccountName(account);

        return (
          <AccountRow key={account.subject} data-test='kept-account'>
            <SwitchButton
              type='button'
              title={`Switch to ${name}`}
              disabled={disabled || busy}
              onClick={() => void switchTo(account.subject)}
            >
              <KeptAccountAvatar account={account} size='2rem' />
              <AccountText>
                <span>{name}</span>
                <small>{keptAccountDetail(account)}</small>
              </AccountText>
            </SwitchButton>
            <IconButton
              title={`Remove ${name} from this device`}
              disabled={disabled || busy}
              onClick={() => setRemoving(account)}
            >
              <FaXmark />
            </IconButton>
          </AccountRow>
        );
      })}
      {removeFailed && (
        <p role='alert'>Could not remove the account. Try again.</p>
      )}
      {failed === 'other' && (
        <p role='alert'>
          Could not switch accounts. Your last edit may still be saving, so try
          again in a moment.
        </p>
      )}
      {failed === 'sign-in-needed' && (
        <Column gap='0.5rem'>
          <p role='alert'>
            This device can no longer open that account by itself. Sign in to it
            again.
          </p>
          {signedIn && (
            <Row>
              <Button subtle disabled={busy} onClick={() => void add()}>
                Sign in
              </Button>
            </Row>
          )}
        </Column>
      )}
      {removing && (
        <ConfirmationDialog
          show
          bindShow={show => !show && setRemoving(undefined)}
          title={`Remove ${keptAccountName(removing)} from this device?`}
          confirmLabel='Remove'
          theme={ConfirmationDialogTheme.Alert}
          onConfirm={() => confirmRemove(removing)}
        >
          {mayBeOnlyCopy(store, removing) ? (
            <p>
              This device may hold the only copy of its key. Without a saved
              secret, nobody can open this account or its data again.
            </p>
          ) : (
            <p>
              To use it here again you need to sign in. The account itself is
              not deleted.
            </p>
          )}
        </ConfirmationDialog>
      )}
    </>
  );
}

/** The other accounts and "Add account", for Profile & account. */
export function AccountSwitcher(): JSX.Element {
  const { accounts, busy, add } = useKeptAccounts();

  return (
    <Column gap='0.5rem' data-test='account-switcher'>
      {accounts.length > 0 && <strong>Other accounts on this device</strong>}
      <KeptAccountList />
      <Row>
        <Button
          subtle
          disabled={busy}
          title='Use another account on this device. This one stays signed in.'
          onClick={() => void add()}
          data-test='add-account'
        >
          <FaPlus aria-hidden /> Add account
        </Button>
      </Row>
    </Column>
  );
}

const AccountRow = styled.div`
  display: flex;
  align-items: center;
  gap: 0.5rem;
`;

const SwitchButton = styled(Button).attrs({ subtle: true })`
  flex: 1;
  min-width: 0;
  max-width: 30rem;
  height: auto;
  justify-content: flex-start;
  gap: 0.75rem;
  padding-block: 0.5rem;
  text-align: start;
`;

const AccountText = styled.span`
  display: flex;
  flex-direction: column;
  min-width: 0;

  & > * {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  & > small {
    color: ${p => p.theme.colors.textLight};
  }
`;

const Circle = styled.span<{
  $size: string;
  $color?: string;
  $scale: number;
}>`
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: ${p => p.$size};
  height: ${p => p.$size};
  border-radius: 50%;
  overflow: hidden;
  background: ${p => p.$color ?? 'transparent'};
  /* Dark on the pastel, in both themes, like AgentAvatar. */
  color: #111;
  font-size: calc(${p => p.$size} * ${p => p.$scale});
  font-weight: 600;
`;
