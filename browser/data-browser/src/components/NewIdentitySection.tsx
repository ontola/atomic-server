import { getManagedPortalUrl } from '../helpers/managed/cloudSync';
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Agent,
  JSCryptoProvider,
  agentSubject,
  dataBrowser,
  useStore,
} from '@tomic/react';
import { fetchPrivateDriveSubject } from '../helpers/privateDrive';
import {
  OtherAgentSecretError,
  agentFromOwnSecret,
} from '../helpers/verifyAgentSecret';
import { isOriginWithoutNode } from '../helpers/originNode';
import { isRunningInTauri } from '../helpers/tauri';
import { useSettings } from '../helpers/AppSettings';
import { saveAgentToIDB } from '../helpers/agentStorage';
import {
  applyBroughtAlong,
  prepareIdentitySwitch,
} from '../helpers/bringAlong';
import { saveAgentResource } from '../helpers/startLocalIdentity';
import { reopenRestoredDrive } from '../helpers/driveData';
import { useNavigateWithTransition } from '../hooks/useNavigateWithTransition';
import { constructOpenURL } from '../helpers/navigation';
import { Button } from '@tomic/ui/components/Button';
import { Column, Row } from '@tomic/ui/components/Row';
import {
  CodeBlock,
  writeClipboardText,
} from '@tomic/resource-ui/components/CodeBlock';
import { SecretCodeBlock } from './SecretCodeBlock';
import { UnlockBackupForm } from './UnlockBackupForm';
import toast from 'react-hot-toast';
import { FaDownload } from 'react-icons/fa6';
import { styled } from 'styled-components';
import { ProfileForm } from './ProfileForm';
import {
  offerSecretToBrowser,
  secretUsername,
} from '../helpers/offerSecretToPasswordManager';
import {
  isPasskeySupported,
  PrfUnsupportedError,
} from '../helpers/managed/recovery';

type Step =
  | 'idle'
  | 'creating'
  | 'profile'
  | 'creating-drive'
  | 'recovery-backup'
  | 'secret'
  | 'verify';

interface NewIdentitySectionProps {
  /** Called after the drive is created (or skipped). */
  onDone: () => void;
  /** Invite onboarding resumes acceptance instead of opening the personal drive. */
  navigateToDrive?: boolean;
  /** Called after the agent and drive are created. Use this for any extra server-side steps (e.g. /setup). */
  onAfterCreate?: (driveSubject: string) => Promise<void>;
  /** If true, start creation immediately on mount without showing the button. */
  autoStart?: boolean;
  /**
   * If true, after confirming the secret is saved, the user is signed out and
   * must re-enter the secret to verify they saved it.
   */
  verifySecret?: boolean;
  /** Optional portal target for the step dots indicator. */
  stepIndicatorPortal?: Element | null;
  /** Prefill the profile-name field (e.g. from a managed account email). */
  defaultProfileName?: string;
  /**
   * If true, after creating the identity, offer to back up the agent secret
   * (envelope-encrypted, client-side) so the account can be restored. Only
   * makes sense when signed in to a managed account that can store it.
   */
  offerRecoveryBackup?: boolean;
  /** Encrypt + store the secret under a newly registered passkey AND a
   * freshly generated recovery code. Resolves with the plaintext code to
   * show the user once: the passkey only reaches the devices its vendor
   * syncs it to, the code reaches the rest. Rejects with
   * `PrfUnsupportedError` if this device can't do PRF, which moves the step
   * onto the code-only path. */
  onBackupWithPasskey?: (secret: string) => Promise<string>;
  /** Encrypt + store the secret under a freshly generated recovery code.
   * Resolves with the plaintext code to show the user once. The fallback for
   * devices without passkey support, or when the user asks for it. */
  onBackupWithCode?: (secret: string) => Promise<string>;
  /** Back the secret up under the signed-in account alone (assisted
   * recovery). Resolves true when that worked, which ends onboarding with
   * nothing to register or save; false moves on to the passkey and code
   * step. */
  onBackupWithAccount?: (secret: string) => Promise<boolean>;
  /** The keys of an identity made elsewhere and already saved by the person
   * (a secret made while signing up on the account portal). Used instead of
   * making new ones; everything after the keys happens as usual. */
  presetKeys?: { privateKey: string; agentSubject: string };
}

interface IdentityData {
  secret: string;
  agentSubject: string;
  privateKey: string;
  profileName: string;
  /** The personal drive created for this identity, so onboarding can open it
   * directly when the secret/verify steps are skipped. */
  driveSubject?: string;
}

/**
 * Multi-step onboarding flow for creating a new identity.
 * Steps: idle → creating → profile → creating-drive → secret → verify → done
 *
 * After the username step we create one private drive (read/write: agent only) and set it as home.
 */
export function NewIdentitySection({
  onDone,
  navigateToDrive = true,
  onAfterCreate,
  autoStart = false,
  verifySecret = false,
  stepIndicatorPortal,
  defaultProfileName,
  offerRecoveryBackup = false,
  onBackupWithPasskey,
  onBackupWithCode,
  onBackupWithAccount,
  presetKeys,
}: NewIdentitySectionProps) {
  const store = useStore();
  const { setAgent, setDrive } = useSettings();
  const navigate = useNavigateWithTransition();
  const [step, setStep] = useState<Step>('idle');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [identity, setIdentity] = useState<IdentityData | null>(null);
  const creatingIdentity = useRef(false);
  /** The identity this browser held (a guest) handed its drives to the new one. */
  const broughtAlong = useRef(false);
  /** True after the user copies the secret or saves the backup file. */
  const [secretBackedUp, setSecretBackedUp] = useState(false);
  /** Set once a backup resolves; shown once, then never again. */
  const [recoveryCode, setRecoveryCode] = useState<string | null>(null);
  /** The backup also has a passkey wrapper, so the code screen can say what
   * each key is for. */
  const [passkeyRegistered, setPasskeyRegistered] = useState(false);
  /** null while the capability probe is still running. */
  const [passkeySupported, setPasskeySupported] = useState<boolean | null>(
    null,
  );
  /** True once we've committed to the recovery-code path — either because
   * this device can't do passkeys, or the user asked for a code instead. */
  const [useCodeFallback, setUseCodeFallback] = useState(false);

  // ─── Step: Create Identity ───────────────────────────────────────────────

  const handleCreate = async () => {
    // React StrictMode replays mount effects. A second key generation would
    // replace the active agent while the first identity is still onboarding.
    if (creatingIdentity.current) return;
    creatingIdentity.current = true;
    setStep('creating');
    setLoading(true);
    setError(undefined);

    try {
      const agentKeys = presetKeys ?? (await Agent.generateKeyPair());
      const agentProvider = new JSCryptoProvider(agentKeys.privateKey);
      const agentDID = agentSubject(await agentProvider.getPublicKey());

      // A preset identity is only used when its key really is that agent's.
      if (presetKeys && presetKeys.agentSubject !== agentDID) {
        throw new Error('That secret does not match its identity.');
      }

      const newAgent = new Agent(agentProvider, agentDID);

      // A guest (Get started, no account) has no account of its own: its work
      // comes along to the identity made here, before that one replaces it
      // (the old key must still sign the grants). Same rule as signing in with
      // a secret (`prepareIdentitySwitch`); an identity that is not a guest is
      // only archived here, never handed over unasked.
      // Never in the way of making the account: the guest's key is archived
      // before anything is handed over, so a failed hand-over loses nothing
      // and the reconcile gate can still bring the work along later.
      try {
        broughtAlong.current =
          (await prepareIdentitySwitch(store, agentDID, async () => false)) ===
          'brought';
      } catch (e) {
        broughtAlong.current = false;
        console.warn('Bringing the guest work along failed', e);
      }

      store.setAgent(newAgent);

      // With no node behind the app's origin (the hosted build on the free
      // tier — see `originNode.ts`) this identity exists nowhere but here.
      // Its own resource, and the drive made below, must route to local
      // storage from their first save, or every commit parks in the outbox
      // waiting for a server that is not coming. Same registration Get started
      // uses; `enableCloudSyncForDrive` lifts it when a node is
      // assigned. Registered right after `setAgent` and before anything
      // async, so no consumer can mount `useResource(agent)` and fetch first.
      if (
        !isRunningInTauri() &&
        (getManagedPortalUrl() || isOriginWithoutNode(store.getServerUrl()))
      ) {
        store.registerUnhostedDrive(agentDID);
        store.registerUnhostedDrive(await newAgent.privateDriveSubject());
      }

      setIdentity({
        secret: '', // will be built after drive is created
        agentSubject: agentDID,
        privateKey: agentKeys.privateKey,
        profileName: '',
      });

      setStep('profile');
    } catch (e) {
      creatingIdentity.current = false;
      setError(e instanceof Error ? e.message : String(e));
      setStep('idle');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (autoStart) {
      handleCreate();
    }
  }, []);

  // ─── Step: Profile → private drive (automatic) ───────────────────────────

  function handleProfileSave({
    name,
    picture,
  }: {
    name: string;
    picture?: File;
  }) {
    const trimmed = name.trim();
    setIdentity(prev => (prev ? { ...prev, profileName: trimmed } : null));
    void createPrivateDrive(trimmed, picture);
  }

  /** One private drive per user on this server; becomes default home / initialDrive. */
  async function createPrivateDrive(username: string, picture?: File) {
    if (!identity) return;

    setStep('creating-drive');
    setLoading(true);
    setError(undefined);

    try {
      const agent = store.getAgent();

      if (!agent || agent.subject === undefined) {
        throw new Error('No agent set');
      }

      const agentResource = await saveAgentResource(
        store,
        identity.agentSubject,
        username,
      );

      // The agent exists on the server only from the save above, so the
      // picture goes up after it. A failed upload must not cost the account:
      // the picture can be added later in the profile.
      if (picture) {
        try {
          const [uploaded] = await store.uploadFiles(
            [picture],
            identity.agentSubject,
          );

          if (uploaded) {
            await agentResource.set(dataBrowser.properties.icon, uploaded);
            await agentResource.save();
          }
        } catch (e) {
          console.warn('Profile picture upload failed', e);
          toast.error(
            'Your profile picture could not be uploaded. You can add it later in your profile.',
          );
        }
      }

      const driveName = username ? `${username}'s Drive` : 'Personal';

      const resource = await store.createDrive(driveName, {
        description:
          'Your personal space on this server. Only you can read and write here.',
      });

      const finalSecret = Agent.buildSecret(
        identity.privateKey,
        identity.agentSubject,
        resource.subject,
      );

      await saveAgentToIDB(finalSecret);

      setIdentity(prev =>
        prev
          ? { ...prev, secret: finalSecret, driveSubject: resource.subject }
          : null,
      );

      const updatedAgent = await Agent.fromSecret(finalSecret);
      store.setAgent(updatedAgent);

      setDrive(resource.subject);

      if (broughtAlong.current) {
        // Lists the guest's drives in the new home and imports its unhosted
        // ones. Never blocks onboarding: until it succeeds the record stays
        // and the reconcile gate retries it.
        try {
          await applyBroughtAlong(
            store,
            identity.agentSubject,
            resource.subject,
          );
        } catch (e) {
          console.warn('Bringing the guest work along failed, will retry', e);
        }
      }

      if (onAfterCreate) {
        await onAfterCreate(resource.subject);
      }

      // Signing in is enough to get back in: nothing for the person to
      // register or write down, and the secret is still revealable from
      // Settings, so skip straight to the workspace.
      if (
        offerRecoveryBackup &&
        onBackupWithAccount &&
        (await onBackupWithAccount(finalSecret))
      ) {
        await finishWithoutSecretStep(resource.subject);

        return;
      }

      setStep(
        offerRecoveryBackup && (onBackupWithPasskey || onBackupWithCode)
          ? 'recovery-backup'
          : 'secret',
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setStep('profile');
    } finally {
      setLoading(false);
    }
  }

  // ─── Step: Back up secret (encrypted recovery) ───────────────────────────

  // Probed once the backup step is reached, so the step can lead with the
  // passkey path (passkey + code) and only fall back to a code alone where
  // PRF genuinely isn't available.
  useEffect(() => {
    if (step !== 'recovery-backup') return;
    let cancelled = false;

    void isPasskeySupported().then(supported => {
      if (cancelled) return;

      setPasskeySupported(supported);

      if (!supported) setUseCodeFallback(true);
    });

    return () => {
      cancelled = true;
    };
  }, [step]);

  /**
   * End onboarding without ever showing the raw secret.
   *
   * Only safe once a backup exists: the secret is then recoverable at any
   * time from Settings (one passkey prompt), so displaying it here would just
   * be a second thing to store. With no backup, the reveal + verify steps
   * stay — it really is the only copy.
   */
  async function finishWithoutSecretStep(
    driveSubject = identity?.driveSubject,
  ) {
    if (driveSubject) {
      setDrive(driveSubject);
      // An earlier lookup can have cached "not found" before creation.
      // Read the now-persisted drive and profile before opening the workspace.
      await reopenRestoredDrive(store, driveSubject);
      if (navigateToDrive) navigate(constructOpenURL(driveSubject));
    }

    onDone();
  }

  async function handleBackupWithPasskey() {
    if (!identity || !onBackupWithPasskey) {
      setStep('secret');

      return;
    }

    setLoading(true);
    setError(undefined);

    try {
      const code = await onBackupWithPasskey(identity.secret);
      setPasskeyRegistered(true);
      setRecoveryCode(code);
    } catch (e) {
      if (e instanceof PrfUnsupportedError) {
        // The authenticator turned out not to support PRF (only knowable by
        // trying). Move to the code path rather than dead-ending.
        setPasskeySupported(false);
        setUseCodeFallback(true);
        setError(`${e.message} You can save a recovery code instead.`);
      } else {
        setError(
          e instanceof Error
            ? e.message
            : 'Could not back up your secret. You can still save it yourself.',
        );
      }
    } finally {
      setLoading(false);
    }
  }

  async function handleGenerateRecoveryCode() {
    if (!identity || !onBackupWithCode) {
      setStep('secret');

      return;
    }

    setLoading(true);
    setError(undefined);

    try {
      const code = await onBackupWithCode(identity.secret);
      setRecoveryCode(code);
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : 'Could not back up your secret. You can still save it yourself.',
      );
    } finally {
      setLoading(false);
    }
  }

  // ─── Step: Confirm Secret ───────────────────────────────────────────────

  function handleConfirmSecret() {
    if (!identity) return;

    if (verifySecret) {
      // Sign out and go to verify step
      setAgent(undefined);
      saveAgentToIDB(undefined);
      setStep('verify');
    } else {
      // Skip verify, we're done
      onDone();
    }
  }

  // ─── Step: Verify Secret ──────────────────────────────────────────────────

  async function handleVerify(input: string) {
    if (!identity) return;

    setLoading(true);
    setError(undefined);

    try {
      // Only the key made in this signup proves it was saved; a valid key of
      // another agent would silently sign in as that agent instead. Checked
      // before anything is stored, set or opened.
      await agentFromOwnSecret(input, identity.agentSubject);
    } catch (e) {
      setError(
        e instanceof OtherAgentSecretError
          ? e.message
          : 'The secret is invalid. Make sure you copied it correctly.',
      );
      setLoading(false);

      return;
    }

    try {
      const agent = await Agent.fromSecret(identity.secret);
      await saveAgentToIDB(identity.secret);
      setAgent(agent);

      const home = await fetchPrivateDriveSubject(store, agent);

      if (home) {
        setDrive(home);
        if (navigateToDrive) navigate(constructOpenURL(home));
      }

      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }

  // ─── Render ────────────────────────────────────────────────────────────────

  const stepIndicator = (
    <StepIndicator step={step} verifySecret={verifySecret} />
  );

  return (
    <Column gap='1.5rem'>
      {stepIndicatorPortal
        ? createPortal(stepIndicator, stepIndicatorPortal, 'step-indicator')
        : stepIndicator}

      {step === 'idle' && (
        <Column key='idle' gap='1rem'>
          <p key='copy'>
            Create a new Agent on this server. We will set your username and
            create a personal drive as your home.
          </p>
          {error && <ErrorText key='error'>{error}</ErrorText>}
          <Button key='create' onClick={handleCreate} disabled={loading}>
            {loading ? 'Generating...' : 'Create new identity'}
          </Button>
        </Column>
      )}

      {step === 'creating' && (
        <Column key='creating' gap='1rem'>
          <p>Generating your identity...</p>
        </Column>
      )}

      {step === 'profile' && identity && (
        <ProfileForm
          key='profile'
          fieldId='profile-name'
          autoFocus
          error={error ? new Error(error) : undefined}
          disabled={loading}
          onSave={handleProfileSave}
          initialName={defaultProfileName}
        />
      )}

      {step === 'creating-drive' && (
        <Column key='creating-drive' gap='1rem'>
          <p>Creating your personal drive…</p>
        </Column>
      )}

      {step === 'recovery-backup' && identity && (
        <RecoveryBackupStep
          key='recovery-backup'
          error={error}
          loading={loading}
          passkeySupported={passkeySupported}
          useCodeFallback={useCodeFallback || !onBackupWithPasskey}
          recoveryCode={recoveryCode}
          passkeyRegistered={passkeyRegistered}
          onUsePasskey={handleBackupWithPasskey}
          onUseCodeInstead={() => {
            setError(undefined);
            setUseCodeFallback(true);
          }}
          onGenerate={handleGenerateRecoveryCode}
          onContinue={() => finishWithoutSecretStep()}
          onSkip={() => {
            setError(undefined);
            setStep('secret');
          }}
        />
      )}

      {step === 'secret' && identity && (
        <SecretStep
          key='secret'
          secret={identity.secret}
          name={identity.profileName}
          secretBackedUp={secretBackedUp}
          onCopy={() => setSecretBackedUp(true)}
          onDownloadBackup={() => setSecretBackedUp(true)}
          onConfirm={handleConfirmSecret}
          verifySecret={verifySecret}
        />
      )}

      {step === 'verify' && identity && (
        <VerifyStep
          key='verify'
          busy={loading}
          error={error}
          onVerify={handleVerify}
        />
      )}
    </Column>
  );
}

// ─── Sub-components ─────────────────────────────────────────────────────────

const STEPS_SECRET = ['profile', 'secret', 'verify'];
const STEPS_NO_SECRET = ['profile', 'secret'];

function StepIndicator({
  step,
  verifySecret,
}: {
  step: Step;
  verifySecret: boolean;
}) {
  const steps = verifySecret ? STEPS_SECRET : STEPS_NO_SECRET;
  const currentIndex = steps.indexOf(step);

  if (
    currentIndex === -1 ||
    step === 'idle' ||
    step === 'creating' ||
    step === 'creating-drive'
  ) {
    return null;
  }

  return (
    <StepDots>
      {steps.map((s, i) => (
        <StepDot key={s} active={i === currentIndex} done={i < currentIndex} />
      ))}
    </StepDots>
  );
}

function StepDot({ active, done }: { active: boolean; done: boolean }) {
  return (
    <Dot
      style={{
        background: active ? '#333' : done ? '#888' : '#ccc',
      }}
    />
  );
}

const Dot = styled.span`
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 50%;
`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const StepDots = styled.div.attrs(() => ({ 'data-step-dots': 'true' }) as any)`
  display: flex;
  gap: 6px;
  justify-content: center;
`;

function downloadSecretBackupFile(secret: string): void {
  const when = new Date().toISOString();
  const lines = [
    'Atomic Server — agent secret backup',
    '',
    'IMPORTANT: Store this file (or the secret line) somewhere only you can access.',
    'Without it you cannot sign in after clearing the browser or on another device.',
    'Anyone who gets this secret can access your account on this server.',
    '',
    `Created: ${when}`,
    '',
    '--- SECRET (single line; keep exactly as-is) ---',
    secret,
    '--- END ---',
    '',
  ];
  const blob = new Blob([lines.join('\n')], {
    type: 'text/plain;charset=utf-8',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `atomic-agent-backup-${when.slice(0, 10)}.txt`;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/**
 * Hands over a new account's secret. Shared by account creation and by
 * accepting an invite with a new account, so both say the same thing.
 */
export function SecretStep({
  secret,
  name,
  secretBackedUp,
  onCopy,
  onDownloadBackup,
  onConfirm,
  verifySecret,
}: {
  secret: string;
  /** The account's name; a password manager files the secret under it. */
  name?: string;
  secretBackedUp: boolean;
  onCopy: () => void;
  onDownloadBackup: () => void;
  onConfirm: () => void;
  verifySecret: boolean;
}) {
  /** The password manager was asked. Whether it saved anything is unknown. */
  const [offered, setOffered] = useState(false);
  const username = secretUsername(name, secret);

  // Extensions such as Bitwarden and 1Password watch the submit itself.
  function handleSave(event: React.FormEvent) {
    event.preventDefault();
    setOffered(true);
    void offerSecretToBrowser(username, secret);
  }

  async function handleCopy(event: React.MouseEvent<HTMLElement>) {
    if (await writeClipboardText(secret, event.currentTarget)) {
      toast.success('Copied to clipboard');
      onCopy();
    } else {
      toast.error('Clipboard access is blocked. Select the text and copy it.');
    }
  }

  function handleDownload() {
    downloadSecretBackupFile(secret);
    toast.success(
      'Backup file downloaded — move it out of Downloads if you share this computer',
    );
    onDownloadBackup();
  }

  return (
    <Column gap='1rem'>
      <h3 key='title'>Save your secret</h3>
      <p key='save'>
        <strong>Copy this and save it in your password manager.</strong>
      </p>
      <p key='what'>
        This is your secret. You use it to sign in on other devices. Anyone who
        has it can use your account, so never share it. If you lose it, nobody
        can recover it for you.
      </p>
      <form key='form' onSubmit={handleSave}>
        <Column gap='1rem'>
          <SecretFields key='fields'>
            <div key='credentials' aria-hidden data-credentials>
              <input
                name='username'
                autoComplete='username'
                value={username}
                readOnly
                tabIndex={-1}
              />
              <input
                name='password'
                type='password'
                autoComplete='new-password'
                value={secret}
                readOnly
                tabIndex={-1}
              />
            </div>
            <ShortSecretCodeBlock
              key='code'
              className='secret-protected'
              content={secret}
              onCopy={onCopy}
            />
          </SecretFields>
          <Row key='download' gap='0.75rem' wrapItems>
            <Button type='submit' subtle={secretBackedUp || offered}>
              Save in password manager
            </Button>
            <Button type='button' subtle onClick={handleCopy}>
              Copy secret
            </Button>
            <Button type='button' subtle onClick={handleDownload}>
              <FaDownload
                key='icon'
                aria-hidden
                style={{ marginRight: '0.45em' }}
              />
              Save backup file…
            </Button>
          </Row>
        </Column>
      </form>
      {offered && !secretBackedUp ? (
        <p key='not-asked' role='status'>
          Did your password manager not ask? Copy the secret and save it there
          yourself.
        </p>
      ) : null}
      {secretBackedUp || offered ? (
        <React.Fragment key='confirm'>
          <p key='warning'>
            Have you saved your secret? You need it to sign in again.
          </p>
          <Row key='confirm-row' gap='1rem' wrapItems>
            <Button onClick={onConfirm}>
              {verifySecret
                ? "Yes, I've stored it — sign me out to verify"
                : "Yes, I've stored it safely"}
            </Button>
          </Row>
        </React.Fragment>
      ) : null}
    </Column>
  );
}

function VerifyStep({
  busy,
  error,
  onVerify,
}: {
  busy: boolean;
  error: string | undefined;
  onVerify: (input: string) => void;
}) {
  return (
    <Column gap='1rem'>
      <h3 key='title'>Verify your secret</h3>
      <p key='copy'>
        You have been signed out to verify that you saved your secret. Enter it
        below to sign in.
      </p>
      <UnlockBackupForm
        key='form'
        methods={['secret']}
        autoFocus
        inputLabel='Enter your Agent Secret'
        busy={busy}
        error={error}
        onUnlock={(_method, input = '') => onVerify(input)}
      />
    </Column>
  );
}

function RecoveryBackupStep({
  error,
  loading,
  passkeySupported,
  useCodeFallback,
  recoveryCode,
  passkeyRegistered,
  onUsePasskey,
  onUseCodeInstead,
  onGenerate,
  onContinue,
  onSkip,
}: {
  error: string | undefined;
  loading: boolean;
  passkeySupported: boolean | null;
  useCodeFallback: boolean;
  recoveryCode: string | null;
  passkeyRegistered: boolean;
  onUsePasskey: () => void;
  onUseCodeInstead: () => void;
  onGenerate: () => void;
  onContinue: () => void;
  onSkip: () => void;
}) {
  // Skipping is the one irreversible choice here: without a backup, a lost
  // secret means the account (and its data) can never be recovered — by anyone.
  // So skip is two-stage: the button arms a stark confirmation before it takes.
  const [confirmingSkip, setConfirmingSkip] = useState(false);
  /** True after the user copies the recovery code — same "confirm you saved
   * it before continuing" idiom as {@link SecretStep}'s `secretBackedUp`. */
  const [codeSaved, setCodeSaved] = useState(false);
  // A script-scope string rather than JSX text: as JSX text inside this
  // ternary, the i18n extractor (wuchale) emitted the nested-message form
  // without its enclosing callback, and the dev build threw
  // `_w_ctx_ is not defined` on every onboarding run. See the CI note in
  // atomic-saas's portal e2e.
  const confirmSavedLabel = "Yes, I've stored it safely";

  if (confirmingSkip) {
    return (
      <Column gap='1rem'>
        <h3 key='title'>Skip this?</h3>
        <SkipWarning key='warning' role='alert'>
          <strong>Then it&apos;s all on you.</strong> We&apos;ll show you your
          secret next — it&apos;s the only copy that will ever exist, nobody can
          reset it for you, and losing it means losing your account and
          everything in it. Fine if you&apos;ll genuinely keep it safe.
        </SkipWarning>
        <Row key='actions' gap='1rem' wrapItems>
          <ContinueButton
            type='button'
            onClick={() => setConfirmingSkip(false)}
            disabled={loading}
          >
            Protect my account
          </ContinueButton>
          <Button type='button' subtle onClick={onSkip} disabled={loading}>
            Skip anyway
          </Button>
        </Row>
      </Column>
    );
  }

  if (recoveryCode) {
    return (
      <Column gap='1rem'>
        <h3 key='title'>Save your recovery code</h3>
        {passkeyRegistered && (
          <p key='why'>
            Your passkey opens this account on this device and wherever it syncs
            to. This code opens it on every other device — a phone, a different
            browser, a new computer.
          </p>
        )}
        <p key='important'>
          Keep it somewhere safe. You&apos;ll need it — plus your email — to get
          back in. We can&apos;t show it again, but you can generate a new one
          from Settings whenever you like.
        </p>
        <StyledCodeBlock
          key='code'
          className='recovery-code-block'
          wordWrap
          content={recoveryCode}
          onCopy={() => setCodeSaved(true)}
        />
        {codeSaved ? (
          <React.Fragment key='confirm'>
            <p key='warning'>
              Are you sure you&apos;ve stored this code somewhere safe? You
              cannot recover your account without it.
            </p>
            <Row key='confirm-row' gap='1rem' wrapItems>
              <ContinueButton onClick={onContinue}>
                {confirmSavedLabel}
              </ContinueButton>
            </Row>
          </React.Fragment>
        ) : (
          <Button key='disabled' disabled>
            Copy the code to continue
          </Button>
        )}
      </Column>
    );
  }

  // Still probing what this device supports — don't flash the code path
  // first only to replace it a moment later.
  if (passkeySupported === null && !useCodeFallback) {
    return (
      <Column gap='1rem'>
        <h3 key='title'>Back up your secret?</h3>
        <p key='checking'>Checking what this device supports…</p>
      </Column>
    );
  }

  if (useCodeFallback) {
    return (
      <Column gap='1rem'>
        <h3 key='title'>Save a recovery code</h3>
        <p key='copy'>
          {passkeySupported === false
            ? 'This device can’t use passkeys, so we’ll give you a recovery code instead — a spare key for your account.'
            : 'A spare key for your account.'}{' '}
          You&apos;ll also need to sign in to your email to use it, so it&apos;s
          safe to keep in a password manager or on paper.
        </p>
        {error && <ErrorText key='error'>{error}</ErrorText>}
        <Row key='actions' gap='1rem' wrapItems>
          <ContinueButton type='button' onClick={onGenerate} disabled={loading}>
            {loading ? 'Generating…' : 'Generate my recovery code'}
          </ContinueButton>
          <Button
            type='button'
            subtle
            onClick={() => setConfirmingSkip(true)}
            disabled={loading}
          >
            Skip, I&apos;ll save it myself
          </Button>
        </Row>
      </Column>
    );
  }

  // The default path: a passkey for everyday unlocking, plus a recovery code
  // for the devices the passkey does not reach. Passkeys sync within one
  // vendor's keychain only, so "it works on your other devices" was true for
  // some of them; the code is what makes it true for all.
  return (
    <Column gap='1rem'>
      <h3 key='title'>Protect your account</h3>
      <p key='copy'>
        Use your fingerprint, face, or screen lock — the same one that unlocks
        this device. You&apos;ll also get a recovery code for devices your
        passkey doesn&apos;t sync to.
      </p>
      {error && <ErrorText key='error'>{error}</ErrorText>}
      <Row key='actions' gap='1rem' wrapItems>
        <ContinueButton type='button' onClick={onUsePasskey} disabled={loading}>
          {loading ? 'Waiting for your passkey…' : 'Use a passkey'}
        </ContinueButton>
        <Button
          type='button'
          subtle
          onClick={onUseCodeInstead}
          disabled={loading}
        >
          Use a recovery code instead
        </Button>
        <Button
          type='button'
          subtle
          onClick={() => setConfirmingSkip(true)}
          disabled={loading}
        >
          Skip, I&apos;ll save it myself
        </Button>
      </Row>
    </Column>
  );
}

// ─── Styles ──────────────────────────────────────────────────────────────────

const SkipWarning = styled.p`
  margin: 0;
  padding: 0.9rem 1rem;
  border-radius: ${p => p.theme.radius};
  border: 1px solid ${p => p.theme.colors.alert};
  background: ${p => p.theme.colors.alert}14;
  color: ${p => p.theme.colors.text};
  line-height: 1.5;

  strong {
    color: ${p => p.theme.colors.alert};
  }
`;

/**
 * Real username and password fields, because a password manager only offers to
 * save what it finds in a form, and skips fields that are not displayed. They
 * lie behind the opaque code block, which shows the same secret.
 */
const SecretFields = styled.div`
  position: relative;
  isolation: isolate;

  & > [data-credentials] {
    position: absolute;
    inset: 0.5rem;
    z-index: -1;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    pointer-events: none;
  }

  & input {
    flex: 1;
    min-width: 0;
    min-height: 0;
    border: 0;
  }
`;

/** About four lines, so the buttons under it stay on a phone's screen. */
const ShortSecretCodeBlock = styled(SecretCodeBlock)`
  /* The fields behind it fill the wrapper: a margin here would show them. */
  margin: 0;
  max-height: 6.5rem;
  overflow-y: auto;
`;

/**
 * The recovery code is deliberately *not* blurred: it's shown exactly once,
 * for the user to copy or write down there and then. The agent secret is the
 * opposite case and uses {@link SecretCodeBlock}.
 */
const StyledCodeBlock = styled(CodeBlock)`
  word-break: break-word;

  & button {
    top: ${p => p.theme.size(1)};
    right: ${p => p.theme.size(1)};
  }
`;

const ErrorText = styled.p`
  color: ${p => p.theme.colors.alert};
  margin: 0;
`;

const ContinueButton = styled(Button)`
  align-self: flex-start;
  padding-inline: 1rem;
`;
