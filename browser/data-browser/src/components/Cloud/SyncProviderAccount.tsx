import { styled } from 'styled-components';
import { FaCloud } from 'react-icons/fa6';
import { CardIcon, CARD_SUB_FONT, CARD_TITLE_FONT } from '../cardSurface';
import { PRODUCT_NAME } from '../../helpers/managed/product';
import { openExternal } from '../../helpers/openExternal';
import { isRunningInTauri } from '../../helpers/tauri';
import { openSaveWorkDialog } from '../SaveWork/saveWorkDialogState';
import type { AccountState } from '../../hooks/useAccountState';
import { Button } from '@tomic/ui/components/Button';

export interface SyncProviderAccountProps {
  portalUrl: string;
  account: AccountState;
  emailRecoveryOn: boolean;
}

/**
 * The account entry point in the Sync page's provider card, for every state an
 * account can be in (see `useAccountState`). Without a session it opens the app's one sign-in dialog (every option, the secret included),
 * which finishes in the system browser where the app cannot hold the cookie.
 */
export function SyncProviderAccount({
  portalUrl,
  account,
  emailRecoveryOn,
}: SyncProviderAccountProps) {
  const name = account.address ?? 'Your account';
  const url = `${portalUrl}/dashboard`;

  return (
    <ProviderHeader>
      <CardIcon $tone='provider'>
        <FaCloud />
      </CardIcon>
      <AccountBody>
        <AccountLabel>{PRODUCT_NAME}</AccountLabel>
        <AccountEmail data-testid='provider-account'>
          {account.status === 'signed-in'
            ? emailRecoveryOn
              ? `${name} · Email recovery on`
              : name
            : account.status === 'checking'
              ? 'Checking your account…'
              : account.status === 'unreachable'
                ? `${PRODUCT_NAME} could not be reached. Your account is checked again when you are back online.`
                : account.status === 'needs-sign-in'
                  ? `${name} · Not signed in`
                  : 'Not signed in'}
        </AccountEmail>
      </AccountBody>
      {account.status === 'signed-in' ? (
        <PortalLink
          data-testid='provider-portal-link'
          href={url}
          target={isRunningInTauri() ? undefined : '_blank'}
          rel='noreferrer'
          onClick={event => {
            event.preventDefault();
            void openExternal(url);
          }}
        >
          Manage account →
        </PortalLink>
      ) : account.status === 'checking' ||
        account.status === 'unreachable' ? null : (
        <SignInButton
          clean
          data-testid='provider-signin'
          onClick={() => openSaveWorkDialog('sign-in')}
        >
          {account.status === 'needs-sign-in' ? (
            <>Sign in again →</>
          ) : (
            <>Sign in →</>
          )}
        </SignInButton>
      )}
    </ProviderHeader>
  );
}

const ProviderHeader = styled.div`
  display: flex;
  align-items: center;
  gap: 0.75rem;
  padding: 0.9rem 1rem;
`;
const AccountBody = styled.div`
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
`;
const AccountLabel = styled.span`
  font-size: ${CARD_TITLE_FONT};
  font-weight: 600;
`;
const AccountEmail = styled.span`
  color: ${p => p.theme.colors.textLight};
  font-size: ${CARD_SUB_FONT};
  overflow-wrap: anywhere;
`;
const PortalLink = styled.a`
  color: ${p => p.theme.colors.main};
  font-size: 0.8rem;
  text-decoration: none;
  margin-top: 0.15rem;
  &:hover {
    text-decoration: underline;
  }
`;

const SignInButton = styled(Button)`
  color: ${p => p.theme.colors.main};
  font-size: 0.8rem;
  margin-top: 0.15rem;
  &:hover {
    text-decoration: underline;
  }
`;
