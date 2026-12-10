import { useEffect } from 'react';
import toast from 'react-hot-toast';
import { styled } from 'styled-components';
import { useStore } from '@tomic/react';
import { useSettings } from '../helpers/AppSettings';
import { CLOUD_SERVER_PRICE, Price } from '../helpers/cloudServerPrice';
import { paths } from '../routes/paths';
import { useNavigateWithTransition } from '../hooks/useNavigateWithTransition';
import { Button } from '@tomic/ui/components/Button';
import { ToastBody } from './Notifications/toastStyles';
import {
  AUTO_BACKUP_RETRY_MS,
  backUpOwnDrives,
  onVaultFull,
  watchForVaultBackups,
} from '../helpers/managed/vaultAutoBackup';

const amount = <Price value={CLOUD_SERVER_PRICE} />;

/**
 * Keeps the signed-in account's own drives (its personal drive and the
 * unhosted drives it made) backed up in Cloud Vault while the app is open.
 * Renders nothing.
 *
 * Two jobs. At boot, and whenever the agent changes, it enrols those drives
 * and backs them up once — which is how an account that predates automatic
 * backup, or that only ever signs in on this device, gets covered without
 * going through sign-in again. After that it backs the open drive up again a
 * while after each edit. Periodic retries cover late account linking and data
 * arriving after startup. Both paths require an eligible account session.
 */
export function CloudVaultWatcher() {
  const store = useStore();
  const { agent } = useSettings();
  const subject = agent?.subject;
  const navigate = useNavigateWithTransition();

  useEffect(() => watchForVaultBackups(store), [store]);

  // A full vault is an upsell moment, not an error: no Bugsnag, and a button
  // that goes to the plans for that drive. A drive that is too large to store
  // gets the same notice with its own sentence.
  useEffect(
    () =>
      onVaultFull((drive, reason) => {
        toast.custom(
          t => (
            <VaultFullToast
              role='alert'
              data-testid={`vault-blocked-${reason}`}
            >
              <ToastBody>
                <VaultFullText>
                  {reason === 'too-large'
                    ? 'This drive is too large for Cloud Vault, so it is not being backed up.'
                    : 'Cloud Vault is full, so this drive is not being backed up.'}
                </VaultFullText>
              </ToastBody>
              <UpgradeButton
                onClick={() => {
                  toast.dismiss(t.id);
                  // The vault panel, which gives the sizes, is under
                  // "Account & security".
                  void navigate(
                    `${reason === 'too-large' ? paths.accountSettings : paths.sync}&${new URLSearchParams({ drive })}`,
                  );
                }}
              >
                {/* A larger plan does not lift the limit on one object, so
                    this is not an upsell: the vault panel says what is wrong. */}
                {reason === 'too-large' ? (
                  'Open settings'
                ) : (
                  <>Upgrade to Cloud Server from {amount}</>
                )}
              </UpgradeButton>
              <Button subtle onClick={() => toast.dismiss(t.id)}>
                Not now
              </Button>
            </VaultFullToast>
          ),
          { id: `vault-full:${drive}`, duration: Infinity },
        );
      }),
    [navigate],
  );

  useEffect(() => {
    if (!subject || !agent) return;

    let cancelled = false;

    let checking = false;

    const check = async () => {
      if (checking || cancelled) return;
      checking = true;

      try {
        await backUpOwnDrives(store, agent);
      } finally {
        checking = false;
      }
    };

    void check();
    // Account linking, restored data and connectivity can arrive after mount.
    const retry = setInterval(() => void check(), AUTO_BACKUP_RETRY_MS);
    const onOnline = () => void check();
    window.addEventListener('online', onOnline);

    return () => {
      cancelled = true;
      clearInterval(retry);
      window.removeEventListener('online', onOnline);
    };
    // `agent` is a new object on every settings render; its subject is what
    // identifies a sign-in.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, subject]);

  return null;
}

const VaultFullToast = styled.div`
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.6rem;
  max-width: 22rem;
  padding: 0.7rem 0.8rem;
  border: 1px solid ${p => p.theme.colors.alert};
  border-radius: ${p => p.theme.radius};
  background: ${p => p.theme.colors.bg};
  box-shadow: ${p => p.theme.boxShadowSoft};
  color: ${p => p.theme.colors.text};
`;

const UpgradeButton = styled(Button)`
  max-width: 100%;
  white-space: normal;
  text-align: start;
`;

/** Unlike a chat toast title, this sentence must wrap, not be cut off. */
const VaultFullText = styled.span`
  font-weight: 600;
  font-size: 0.85rem;
`;
