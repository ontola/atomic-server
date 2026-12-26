import { styled } from 'styled-components';
import { useEffect, useRef, useState } from 'react';
import { core, urls, useCurrentAgent, useStore } from '@tomic/react';
import { useSettings } from '../../helpers/AppSettings';
import { Button } from '@tomic/ui/components/Button';
import { Column, Row } from '@tomic/ui/components/Row';
import { WarningBlock } from '@tomic/ui/components/WarningBlock';
import { AccountRecoveryCard } from '../AccountRecoveryCard';
import { RecoveryCheck } from '../RecoveryCheck';
import { ConnectedAppsCard } from '../ConnectedAppsCard';
import { AgentProfileHeader } from '../AgentProfileHeader';
import { DeviceLockCard } from '../DeviceLockCard';
import { AccountSwitcher } from '../KeptAccounts';
import { SignInButton } from '../SignInButton';
import { editURL } from '../../helpers/navigation';
import { useNavigateWithTransition } from '../../hooks/useNavigateWithTransition';
import { useSavedDrives } from '../../hooks/useSavedDrives';
import { useDriveHistory } from '../../hooks/useDriveHistory';
import { usePrivateDrive } from '../../hooks/usePrivateDrive';
import { paths } from '../../routes/paths';
import { useSignOut } from '../../hooks/useSignOut';
import { clearHeartbeat } from '../../helpers/deviceLock';
import toast from 'react-hot-toast';
import { lockAllAccounts } from '@helpers/accountSwitch';
import { Dialog, useDialog } from '../Dialog';
import { useIsLinkedToAccount } from '../../hooks/useIsLinkedToAccount';
import { openSaveWorkDialog } from '../SaveWork/saveWorkDialogState';
import { GuestSignOutConfirm } from './GuestSignOutConfirm';
import { SettingsSection } from './SettingsSection';
import { useSettingsSearch } from './SettingsSearch';
import { settingsKeywords } from './settingsKeywords';

const shortenSubject = (subject: string) =>
  subject.length > 24
    ? `${subject.slice(0, 18)}…${subject.slice(-4)}`
    : subject;

const AgentIdButton = styled.button`
  align-self: flex-start;
  font-family: monospace;
  font-size: 0.75rem;
  color: ${p => p.theme.colors.textLight};
  background: none;
  border: none;
  padding: 0;
  cursor: pointer;

  &:hover {
    color: ${p => p.theme.colors.main};
  }
`;

/** Two top-level sections: Profile & account (name, avatar, sign out) and
 *  Security (recovery, apps and keys, this device). One component because
 *  both share the sign-out flow. The atomic.place card (Cloud Vault, Cloud
 *  Server, AI credits) is under Sync & devices. */
export function AccountSettings() {
  const store = useStore();
  const { agent, drive, setAgent, setDrive } = useSettings();
  // Sometimes the settings context can briefly lag behind the store on first
  // navigation. Fall back to the store-backed hook to avoid flashing the
  // logged-out panel for signed-in users.
  const [storeAgent] = useCurrentAgent();
  const effectiveAgent = agent ?? storeAgent ?? store.getAgent();
  const navigate = useNavigateWithTransition();
  const leavingAccount = useRef(false);
  const signOut = useSignOut();
  const linked = useIsLinkedToAccount();
  const [confirmProps, showConfirm, closeConfirm, confirmOpen] = useDialog();
  // The options of the sign-out the guest was asked to confirm.
  const [pendingSignOut, setPendingSignOut] = useState<{ forget?: boolean }>();
  const { section } = useSettingsSearch();

  const { privateDrive, loading: privateDriveLoading } = usePrivateDrive();
  const [savedDrives] = useSavedDrives();
  const [, , removeFromHistory] = useDriveHistory(savedDrives);

  // atomic.place sends someone here to add a passkey (`?add=passkey`): only
  // this app holds the identity, so only here can a new passkey also open the
  // backup. Say so, and open the recovery section.
  const [addPasskey] = useState(
    () => new URLSearchParams(window.location.search).get('add') === 'passkey',
  );

  // Asked for by link while signed out → the one canonical sign-in surface is
  // /app/welcome (GettingStartedFlow), not a second login form here.
  useEffect(() => {
    if (
      !effectiveAgent &&
      (section === 'account' || section === 'profile') &&
      !leavingAccount.current
    ) {
      navigate({ to: `${paths.welcome}?return_to=agent`, replace: true });
    }
  }, [effectiveAgent, section, navigate]);

  /**
   * Lock, not sign out: drops the usable agent from this device so the next
   * load needs a passkey (or the secret), while deliberately keeping the
   * control-plane session and the cached backup — it's still your machine and
   * your account, you're just closing the door behind you.
   */
  function handleLockNow() {
    leavingAccount.current = true;
    clearHeartbeat();
    setAgent(undefined);
    setDrive('');
    void lockAllAccounts(store);
    navigate({ to: paths.welcome, replace: true });
  }

  /**
   * `forget` also drops this device's cached copy of the encrypted backup, so
   * signing back in needs the full route again (email, then a passkey or
   * recovery code) rather than just a fingerprint. For shared or borrowed
   * machines.
   */
  function requestSignOut(options: { forget?: boolean } = {}) {
    // A guest's key lives only here; signing out would delete it for good.
    if (linked) return void handleSignOut(options);
    setPendingSignOut(options);
    showConfirm();
  }

  async function handleSignOut({ forget = false } = {}) {
    const currentDrive = drive;
    // Finish clearing the cookie before a subsequent sign-in can set a new one.
    // A late logout response otherwise invalidates the newly-created session.
    leavingAccount.current = true;
    await signOut({ agentSubject: effectiveAgent?.subject, forget });

    // Everything that makes the UI say "signed out" happens now, synchronously.
    // `store.setAgent` drives a `useSyncExternalStore`, so the app re-renders
    // this tick; the private workspace is no longer readable, so clear the
    // active drive rather than leave it on screen; and go to the one sign-in
    // surface. The signed-out redirect above must not replace our destination.
    navigate({ to: paths.welcome, replace: true });

    // Best-effort: if the drive we just left was private, forget it from
    // history too, so it does not reappear as a suggestion to a signed-out
    // browser. Failure here changes nothing the user can see.
    void store
      .getResource(currentDrive)
      .then(driveResource => {
        const readRight = driveResource.get(core.properties.read);
        const readArray = Array.isArray(readRight) ? readRight : [];

        if (!readArray.includes(urls.instances.publicAgent)) {
          removeFromHistory?.(currentDrive);
        }
      })
      .catch(() => undefined);
  }

  async function copyAgentUrl(subject: string) {
    try {
      await navigator.clipboard.writeText(subject);
      toast.success('Identity URL copied');
    } catch (e) {
      store.notifyError(e as Error);
    }
  }

  if (!effectiveAgent) {
    return (
      <SettingsSection
        label='Profile & account'
        id='profile'
        childSearchKeywords={settingsKeywords.profile}
      >
        <SignInButton />
      </SettingsSection>
    );
  }

  return (
    <>
      <SettingsSection
        label='Profile & account'
        id='profile'
        childSearchKeywords={settingsKeywords.profile}
      >
        <Column>
          {effectiveAgent.subject?.startsWith('http://localhost') && (
            <WarningBlock>
              <WarningBlock.Title>Warning:</WarningBlock.Title>
              {
                "You're using a local Agent, which cannot authenticate on other domains, because its URL does not resolve."
              }
            </WarningBlock>
          )}
          <AgentProfileHeader subject={effectiveAgent.subject!} />
          <AgentIdButton
            type='button'
            title='Copy your atomic: URL'
            onClick={() => void copyAgentUrl(effectiveAgent.subject!)}
            data-test='copy-agent-url'
          >
            {shortenSubject(effectiveAgent.subject!)}
          </AgentIdButton>
          <Row>
            <Button
              subtle
              onClick={() => navigate(editURL(effectiveAgent.subject!))}
            >
              More profile fields
            </Button>
            <Button
              subtle
              title='Sign out of this device.'
              onClick={() => requestSignOut()}
              data-test='sign-out'
            >
              Sign out
            </Button>
          </Row>
          <AccountSwitcher />
        </Column>
      </SettingsSection>
      <Dialog {...confirmProps} width='30rem'>
        {confirmOpen && (
          <GuestSignOutConfirm
            onCancel={closeConfirm}
            onSaveFirst={() => {
              closeConfirm();
              openSaveWorkDialog();
            }}
            onConfirm={() => {
              closeConfirm();
              void handleSignOut(pendingSignOut);
            }}
          />
        )}
      </Dialog>
      <SettingsSection
        label='Security'
        id='account'
        childSearchKeywords={settingsKeywords.account}
      >
        <Column>
          <SettingsSection
            label='Account recovery'
            initialState
            {...(addPasskey && { open: true })}
            childSearchKeywords='check recovery passkey backup agent secret new device'
          >
            {addPasskey && (
              <p
                ref={el => el?.scrollIntoView({ block: 'start' })}
                data-test='add-passkey-landing'
              >
                Add your passkey here. A passkey added in the app also unlocks
                your encrypted backup, which only the app can do.
              </p>
            )}
            <AccountRecoveryCard agentSubject={effectiveAgent.subject} />
            <RecoveryCheck agent={effectiveAgent} />
          </SettingsSection>
          {!privateDriveLoading && (privateDrive ?? drive) && (
            <SettingsSection
              label='Apps and keys'
              initialState
              childSearchKeywords='connected apps ai assistant mcp api key token script create revoke'
            >
              <ConnectedAppsCard home={(privateDrive ?? drive)!} />
            </SettingsSection>
          )}
          <SettingsSection
            label='This device'
            initialState
            childSearchKeywords='device lock idle close browser sign out forget backup'
          >
            <DeviceLockCard
              agentSubject={effectiveAgent.subject}
              onLockNow={handleLockNow}
            />
            {/* Here rather than beside "Sign out", because what it does is to
                this device: it drops the copy of the encrypted backup held
                here. */}
            <Row>
              <Button
                subtle
                title='Sign out and remove this device’s copy of your encrypted backup'
                onClick={() => requestSignOut({ forget: true })}
                data-test='sign-out-forget'
              >
                Sign out &amp; forget this device
              </Button>
            </Row>
          </SettingsSection>
        </Column>
      </SettingsSection>
    </>
  );
}
