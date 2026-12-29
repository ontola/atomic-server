import { HostingHint } from '../../components/HostingHint';
import { VisuallyHidden } from '@tomic/ui/components/VisuallyHidden';
import { serverURLStorage } from '../../helpers/serverURLStorage';
import { resumeInviteUrl } from '../../helpers/inviteSignup';
import { signInAccountForRecovery } from '../../helpers/managed/agentSession';
import { endAccountSession } from '../../helpers/managed/signOut';
import { PRODUCT_NAME } from '../../helpers/managed';
import toast from 'react-hot-toast';
import React, { useEffect, useRef, useState } from 'react';
import { styled, keyframes } from 'styled-components';
import { useStore } from '@tomic/react';
import {
  Agent,
  Client,
  decodeSecret,
  normalizeSecret,
  type Store,
} from '@tomic/lib';
import { PasskeyWaiting } from '../../components/PasskeyWaiting';
import { UnlockBackupForm } from '../../components/UnlockBackupForm';
import { isAgentSecret, sameAgentKey } from '../../helpers/verifyAgentSecret';
import { parseReturnPath, returnNeedsKeyOnly } from '../../helpers/returnPath';
import { useNavigateWithTransition } from '../../hooks/useNavigateWithTransition';
import { useWelcomeLayoutEffect } from '../../hooks/useWelcomeLayoutEffect';
import { useSettings } from '../../helpers/AppSettings';
import { useKeptAccounts } from '../../hooks/useKeptAccounts';
import { listKeptAccounts } from '../../helpers/accountSwitch';
import { KeptAccountList } from '../../components/KeptAccounts';
import { pickAccountAddress } from '../../components/SideBar/accountRowName';
import { useAISettings } from '../../components/AI/AISettingsContext';
import { practiceTasks } from '../../components/SideBar/GettingStartedPanel';
import { saveAgentToIDB } from '../../helpers/agentStorage';
import {
  applyBroughtAlong,
  prepareIdentitySwitch,
  type SwitchOutcome,
} from '../../helpers/bringAlong';
import { beat } from '../../helpers/deviceLock';
import { fetchPrivateDriveSubject } from '../../helpers/privateDrive';
import {
  accountHasIdentity,
  accountIdentity,
  connectHostedDrive,
  evaluateIdentityReconciliation,
  needsIdentityChoice,
  shortDid,
} from '../../helpers/managed/reconcile';
import { deviceHasDriveData } from '../../helpers/driveData';
import { discoverHomeServerForApp } from '../../helpers/discoverHomeServer';
import { connectDesktopRecordedHome } from '../../helpers/managed/desktopDrive';
import { startLocalIdentity } from '../../helpers/startLocalIdentity';
import { startWelcomeDrive } from '../../helpers/startWelcomeDrive';
import { openPrivateHome } from '../../helpers/openPrivateHome';
import { privateHomeNudge } from '../../helpers/privateHomeNudge';
import { withDeadline } from '../../helpers/withDeadline';
import { constructOpenURL } from '../../helpers/navigation';
import { sameDrive } from '../../helpers/driveSubjects';
import { stampedDrive } from '@tomic/resource-ui/helpers/owningDrive';
import { getHomeDrive } from '../../helpers/homeDrive';
import { paths } from '../../routes/paths';
import { Button } from '@tomic/ui/components/Button';
import { Column } from '@tomic/ui/components/Row';
import { Details } from '@tomic/ui/components/Details';
import { ResourceRow } from '../ResourceRow';
import { NewIdentitySection } from '../../components/NewIdentitySection';
import {
  accountAddress,
  getManagedAccount,
  getManagedAccountOrNull,
} from '../../helpers/managed/session';
import { getAccountServiceUrl } from '../../helpers/managed/cloudSync';
import { safePortalUrl } from '../../helpers/managed/api';
import {
  fetchManagedInfo,
  accountCreationTarget,
  type AccountCreationTarget,
} from '../../helpers/managedServer';
import {
  ensureVaultBackup,
  restoreListedDrives,
  type VaultRestoreOutcome,
  restoreFromVault,
} from '../../helpers/managed/vaultAutoBackup';
import { isOriginWithoutNode } from '../../helpers/originNode';
import { isRunningInTauri } from '../../helpers/tauri';
import { openExternal } from '../../helpers/openExternal';
import {
  buildEnvelopeV2,
  buildEnvelopeWithAssisted,
  buildEnvelopeWithPasskeyAndCode,
  FreshSignInRequiredError,
  saveRecoverySecret,
  getUnlockableRecoverySecret,
  forgetCachedRecoverySecret,
  readUnlockableCachedBackups,
  envelopeWrapperKinds,
  unlockBackup,
  unlockMethods,
  type UnlockMethod,
  secretAccountConflict,
  upgradeToEnvelopeV2,
  type RecoverySecret,
  type SecretAccountConflict,
} from '../../helpers/managed/recovery';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { CodeBlock } from '../../components/CodeBlock';
import {
  AccountSignInPanel,
  AccountSignInViaBrowser,
} from './AccountSignInPanel';
import { FaArrowLeft, FaXmark } from 'react-icons/fa6';
import { Logo } from '../../components/Logo';
import { ConnectDeviceStep } from './ConnectDeviceStep';
import { RestoringWorkspace } from '../../components/Vault/RestoreProgress';
import { canHoldProviderCookie } from '../../helpers/managed/deviceLink';
import { takeSecretFragment } from '../../helpers/secretFragment';
import {
  Shell,
  Title,
  Subtitle,
  ErrorText,
  Page,
  FooterBar,
  BackLabel,
  Landing,
  Mark,
  ButtonStack,
  PillButton,
  MarkLoading,
} from './chrome';
import { asError } from '@tomic/react';

type Step =
  | 'welcome'
  | 'signin'
  | 'create'
  | 'restore-upgraded'
  | 'secret-conflict'
  | 'bring-along'
  | 'connect-device'
  | 'opening-workspace';

type RestoreState =
  | { phase: 'checking' }
  | { phase: 'no-session' }
  /** `elsewhere`: the account has an identity, just not on this device. */
  | { phase: 'no-backup'; email: string; elsewhere?: boolean }
  | {
      phase: 'ready';
      secret: RecoverySecret;
      email: string;
      /** A portal session is present. Without one the backup came from this
       * device's cache, and signing in to the account opens it as well. */
      signedIn: boolean;
    };

type Props = {
  subject: string;
  initialStep?: Step;
};

/**
 * How long sign-in will wait on a server before deciding this device cannot
 * find out where the account's data lives.
 *
 * Generous, because answering slowly is normal on a cold connection and the
 * cost of giving up early is a screen the user did not need. Bounded, because
 * the alternative is what shipped: an await that never settled, and a spinner
 * that never stopped, on a device holding nothing.
 */
const SIGN_IN_LOOKUP_TIMEOUT_MS = 8_000;

/**
 * Whether this browser is signed in to an account that has an identity, or
 * may have one. No answer about the session itself counts as not signed in, so
 * starting offline works; the reconcile gate still checks later.
 */
async function signedInWithIdentity(): Promise<boolean> {
  const account = await withDeadline(
    getManagedAccountOrNull({ fresh: true }),
    SIGN_IN_LOOKUP_TIMEOUT_MS,
    null,
  );
  if (!account) return false;

  return withDeadline(accountHasIdentity(), SIGN_IN_LOOKUP_TIMEOUT_MS, true);
}

/**
 * How long sign-in waits for a vault restore to start downloading before
 * falling through to the connect-device step.
 */
const VAULT_RESTORE_TIMEOUT_MS = 45_000;

/**
 * How long a restore that did start may go without progress. Generous: the
 * import after the download reports none. The connect-device step then joins
 * the one that still runs (`restoreDrive`), with a way to skip it.
 */
const VAULT_RESTORE_STALL_MS = 180_000;

/** Gives up on `run` when it stalls, not when it is merely slow. */
function unlessStalled<T>(
  run: (onProgress: (fraction: number) => void) => Promise<T>,
  stalled: T,
  onProgress: (fraction: number) => void,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let done = false;

    const giveUp = () => {
      done = true;
      resolve(stalled);
    };

    let timer = setTimeout(giveUp, VAULT_RESTORE_TIMEOUT_MS);

    run(fraction => {
      if (done) return;
      clearTimeout(timer);
      timer = setTimeout(giveUp, VAULT_RESTORE_STALL_MS);
      onProgress(fraction);
    })
      .then(resolve, reject)
      .finally(() => {
        done = true;
        clearTimeout(timer);
      });
  });
}

/** How long signup waits for the first backup, which goes on after that. */
const FIRST_BACKUP_WAIT_MS = 10_000;

type VaultHomeResult = {
  hasData: boolean;
  restored: VaultRestoreOutcome;
  /** Why the vault had nothing, for the connect-device step to show. */
  vaultReason?: string;
};

/**
 * Restore a missing home, and the drives it lists, from Cloud Vault.
 * `'recover'` sends the device to the connect-device step (a signed-in account
 * whose session the vault did not accept); `'stale'` means another identity
 * took over while this ran.
 */
async function restoreHomeFromVault(
  store: Store,
  target: string,
  signedIn: boolean,
  current: () => boolean,
  canRead: (subject: string) => Promise<boolean>,
  onProgress: (fraction: number) => void,
): Promise<VaultHomeResult | 'recover' | 'stale'> {
  const restored = await unlessStalled<VaultRestoreOutcome>(
    report => restoreFromVault(store, target, undefined, report),
    { status: 'failed', error: new Error('timed out') },
    onProgress,
  );

  if (!current()) return 'stale';

  if (
    signedIn &&
    restored.status === 'no-backup' &&
    restored.reason === 'no account session'
  ) {
    return 'recover';
  }

  if (restored.status === 'no-backup')
    return { hasData: false, restored, vaultReason: restored.reason };

  if (restored.status === 'failed')
    return { hasData: false, restored, vaultReason: restored.error.message };

  const hasData = await canRead(target);

  // The drives the home lists come along too, before anything shows them: a
  // guest who registered expects their Welcome drive here.
  if (hasData) {
    await withDeadline(
      restoreListedDrives(store, target),
      VAULT_RESTORE_TIMEOUT_MS,
      [],
    );
  }

  return { hasData, restored };
}

const swapIn = keyframes`
  from {
    opacity: 0;
    transform: translateY(10px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
`;

export function GettingStartedFlow({
  initialStep = 'welcome',
}: Props): React.JSX.Element {
  useWelcomeLayoutEffect();
  const store = useStore();
  const navigate = useNavigateWithTransition();
  const { setAgent, setDrive, setBaseURL, baseURL } = useSettings();
  const { enableAI, needsAccountForAI } = useAISettings();
  // When the connected node is "managed" (reports a dashboard/portal URL via
  // /node-info), account creation goes through the portal (email
  // verification). Self-hosted / FOSS nodes report nothing here, so we keep the
  // local DID-agent creation unchanged.
  const [createTarget, setCreateTarget] =
    useState<AccountCreationTarget | null>(null);
  /**
   * Any control plane this build knows of, which is a weaker question than
   * `createTarget` answers.
   *
   * Creating an account locally is a perfectly good outcome, so that decision
   * stays strict: only a node that says it is managed sends people to a portal.
   * Restoring one is different — the portal is the *only* route, so a screen
   * that cannot name one has nothing to offer at all. Resolved through
   * `getAccountServiceUrl`, so a build-time override counts even before any
   * server has answered, which is the state a wiped browser is in. Null only when
   * the build turned the account service off.
   */
  const [knownPortalUrl, setKnownPortalUrl] = useState<string | null>(() =>
    getAccountServiceUrl(),
  );

  useEffect(() => {
    let cancelled = false;
    void fetchManagedInfo(baseURL).then(info => {
      if (cancelled) return;

      setCreateTarget(accountCreationTarget(info));
      // The remembered provider covers the desktop and Android apps: their
      // embedded node names no portal, and the build may not either, but a
      // device that linked once knows exactly where its account lives.
      setKnownPortalUrl(getAccountServiceUrl(info));
    });

    return () => {
      cancelled = true;
    };
  }, [baseURL]);
  // A user who just verified their email via the managed portal lands at
  // /app/welcome?from_portal=true. Skip the generic Create/Sign-in choice and go
  // straight into identity creation, with the username prefilled from their
  // account email and the new drive given encrypted backup after create. Sync is
  // the premium option and is not enabled here; see `enableEncryptedBackup`.
  const fromManaged =
    new URLSearchParams(window.location.search).get('from_portal') === 'true';
  // The portal hands the account email in the URL (`?from_portal=true&email=…`)
  // so we can prefill the profile name without an authenticated cross-origin
  // call back to the control plane (whose session cookie we don't have here).
  const emailParam =
    new URLSearchParams(window.location.search).get('email') || undefined;
  // Someone who signed up on the portal with a secret they made there: that
  // identity, handed over in the fragment (which no server sees), is the one
  // to open, not a new one. Read once and taken out of the address bar.
  const [presetKeys] = useState(() =>
    fromManaged ? takePresetKeys() : undefined,
  );
  // A sign-in guard (clicking a drive you're not signed in for) sends the user
  // here with `next` carrying that drive's subject, so we open straight to the
  // sign-in step and return them to that drive afterwards (not their home).
  const inviteToken = new URLSearchParams(window.location.search).get('invite');
  const nextDrive =
    new URLSearchParams(window.location.search).get('next') ||
    new URLSearchParams(window.location.search).get('drive') ||
    new URLSearchParams(window.location.search).get('subject') ||
    undefined;
  // Only a few links of our own are accepted (see parseReturnPath);
  // never navigate to an arbitrary return URL supplied by a link.
  const returnPath =
    !fromManaged && !inviteToken && !nextDrive
      ? parseReturnPath(
          new URLSearchParams(window.location.search).get('return_to'),
        )
      : undefined;
  // Most need the key, not a restored drive (adding a passkey needs the local
  // identity unlocked). A link to an app needs a drive to install it in, and
  // may be the first thing a newcomer sees, so it gets the usual welcome.
  const keyOnly = returnNeedsKeyOnly(returnPath);
  const signInRequested =
    new URLSearchParams(window.location.search).get('step') === 'signin';
  // The identity this browser already holds. `App.tsx` reads it from
  // IndexedDB before the first render, so it is here on a cold load of the
  // portal's link too.
  const [heldAgent] = useState(() => store.getAgent()?.subject);
  // A plain `?step=signin` in a browser that holds an identity: the mailed link
  // of a guest who just registered, or the reconcile gate asking for the
  // account's identity instead of this one. The lookup below tells which, and
  // the form waits for it.
  const heldAtSignIn =
    signInRequested && !fromManaged && !inviteToken && !nextDrive && !returnPath
      ? heldAgent
      : undefined;
  // The drive a visitor was reading when they chose to sign in, such as the
  // public root of atomicdata.dev. Signing in from a page (`return_to`) goes
  // back to that page and keeps this drive open; it is not a reason to switch
  // to the account's own. A bare origin is no drive (see `App.tsx`), unless
  // the server names it as its home drive.
  const [viewedDrive] = useState(() => {
    const open = heldAgent ? undefined : store.getDrive();

    return open &&
      (!Client.isBareHttpOrigin(open) || sameDrive(open, getHomeDrive()))
      ? open
      : undefined;
  });
  /**
   * What a portal link (`from_portal`) does with the identity this browser
   * holds. It never replaces it unasked: the email link signs the account in
   * here, and the reconcile gate adopts the held identity silently (decision
   * 2026-06-25). Only an identity the portal handed over (`#secret=`) that is
   * another agent is asked about first, on the `secret-conflict` step.
   */
  const portalHandoff: 'create' | 'keep' | 'ask' =
    !fromManaged || !heldAgent
      ? 'create'
      : !presetKeys || sameAgentKey(presetKeys.agentSubject, heldAgent)
        ? 'keep'
        : 'ask';
  const [step, setStep] = useState<Step>(
    fromManaged
      ? portalHandoff === 'keep'
        ? 'opening-workspace'
        : portalHandoff === 'ask'
          ? 'secret-conflict'
          : 'create'
      : inviteToken || nextDrive || keyOnly || signInRequested
        ? 'signin'
        : initialStep,
  );
  // Welcome is also the destination for lock, sign-out, recovery and resource
  // guards. A portal configuration is not a reason to leave an unlock flow.
  // Account creation and the explicit Back action can still open the portal.
  const [loading, setLoading] = useState(false);
  const [workspaceStage, setWorkspaceStage] = useState<
    'identity' | 'local' | 'backup' | 'setup'
  >('identity');
  /** 0 to 1 while sign-in downloads the workspace from Cloud Vault. */
  const [restoreFraction, setRestoreFraction] = useState<number | null>(null);
  const [error, setError] = useState<Error | undefined>();
  // The drive a freshly signed-in device is missing, handed to the
  // connect-device step. Undefined when no drive resolved at all.
  const [missingDrive, setMissingDrive] = useState<string | undefined>();
  /** Why the vault had nothing for `missingDrive`, if sign-in asked it. */
  const [missingDriveVaultReason, setMissingDriveVaultReason] = useState<
    string | undefined
  >();
  const stepDotsSlotRef = useRef<HTMLDivElement | null>(null);
  /** A pasted secret for another agent, held until the user says which wins.
   * `portalHandoff`: the portal handed over another identity than the one
   * this browser holds; keeping it leaves the portal's identity unused. */
  const [secretConflict, setSecretConflict] = useState<
    (SecretAccountConflict & { secret: string; portalHandoff?: true }) | null
  >(() =>
    portalHandoff === 'ask' && heldAgent && presetKeys
      ? {
          email: shortDid(heldAgent),
          accountAgent: heldAgent,
          secretAgent: presetKeys.agentSubject,
          secret: '',
          portalHandoff: true,
        }
      : null,
  );
  /** The question before this browser's own work is left behind or brought along. */
  const [bringPrompt, setBringPrompt] = useState<{
    drives: string[];
    answer: (bring: boolean) => void;
  } | null>(null);
  /** Shown only after blur/Enter — every prefix of a valid secret is invalid,
   * so erroring while typing would be constant noise. */
  const [secretError, setSecretError] = useState<string | undefined>();
  const [managedUsername, setManagedUsername] = useState<string | undefined>(
    emailParam ? emailParam.split('@')[0] : undefined,
  );
  // Ready immediately for non-managed flows, or when the portal already handed
  // us the email in the URL (no fetch needed).
  const [managedReady, setManagedReady] = useState(
    !fromManaged || !!emailParam,
  );

  // Fallback for older portals that redirect without the `email` param: fetch
  // the managed account email and derive a default username before showing the
  // profile step, so the field comes prefilled. (Requires a managed session in
  // this origin; when absent, we just continue without a prefill.)
  useEffect(() => {
    if (!fromManaged || emailParam) return;
    let cancelled = false;

    void (async () => {
      try {
        const account = await getManagedAccount();

        if (!cancelled && account?.email) {
          setManagedUsername(accountAddress(account).split('@')[0]);
        }
      } catch {
        // Not signed in to the managed (or unreachable) — continue without a
        // prefill; the user can still type a name.
      } finally {
        if (!cancelled) setManagedReady(true);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [fromManaged, emailParam]);

  /** Into the app as the identity this browser holds, without `from_portal`. */
  function continueWithHeldAgent() {
    if (inviteToken) {
      navigate(resumeInviteUrl(inviteToken));

      return;
    }

    const drive = store.getDrive();
    navigate(drive ? constructOpenURL(drive) : '/');
  }

  useEffect(() => {
    if (portalHandoff === 'keep') continueWithHeldAgent();
  }, []);

  // The new drive's subject, captured during onAfterCreate so the recovery
  // backup step can reference it.
  const newDriveSubject = useRef<string | undefined>(undefined);

  /**
   * Set the freshly-created drive up with encrypted backup.
   *
   * **Only runs for accounts arriving from the portal** — the call site is
   * `onAfterCreate={fromManaged ? … : undefined}`, so a self-hosted or FOSS
   * install never reaches it and its onboarding is untouched. Nothing about
   * this is baked into the drive: a vault-enrolled drive is an ordinary
   * local-first drive whose owner happens to have a backup.
   *
   * This used to enroll the drive in managed sync instead. Sync is the premium
   * option, so onboarding no longer pushes it: a new account gets blind
   * encrypted backup, and an always-on peer is something they choose from the
   * Sync page. That also puts the honest version of the pitch first — the tier
   * we cannot read comes as standard, and the tier we can read is opt-in.
   *
   * Best-effort, exactly as the sync enrollment was: the identity and drive
   * both exist by the time this runs, so a failure here leaves a working
   * workspace with backup switched off rather than blocking onboarding. The
   * sidebar then says there is no confirmed backup, and it is retried.
   *
   * A slow upload or a service that does not answer does not hold signup
   * either: the pass goes on in the background.
   */
  async function enableEncryptedBackup(driveSubject: string) {
    newDriveSubject.current = driveSubject;
    // Enrols and backs up straight away. A brand-new drive is a few KB, and an
    // enrollment with nothing in it would report a protection the account
    // does not yet have. Failures are swallowed inside — see above.
    await Promise.race([
      ensureVaultBackup(store, driveSubject),
      new Promise(resolve => setTimeout(resolve, FIRST_BACKUP_WAIT_MS)),
    ]);
  }

  function requireAgentSubject(): string {
    const agentSubject = store.getAgent()?.subject;

    if (!agentSubject) {
      throw new Error('No agent to back up. Try again.');
    }

    return agentSubject;
  }

  /** Label the passkey carries in the user's password manager. */
  function passkeyUserName(): string {
    return emailParam ?? managedUsername ?? 'Atomic account';
  }

  // The default backup: a random DEK encrypts the agent secret, wrapped both
  // by a newly registered passkey's PRF output and by a generated recovery
  // code. The passkey is the everyday key; the code is for every device the
  // passkey does not reach. A passkey "syncs" only within one vendor's
  // keychain (one made in Firefox on a Mac is not in Google Password Manager
  // on an Android phone), so a passkey-only backup locked people out of their
  // own account on their second device. Returns the plaintext code for
  // NewIdentitySection to show once — it's never sent anywhere.
  async function backupWithPasskey(secret: string): Promise<string> {
    const { request, recoveryCode } = await buildEnvelopeWithPasskeyAndCode({
      secret,
      agentSubject: requireAgentSubject(),
      driveSubject: newDriveSubject.current ?? null,
      userName: passkeyUserName(),
    });
    await saveRecoverySecret(request);

    return recoveryCode;
  }

  // The fallback: the DEK is wrapped by a generated recovery code (Argon2id)
  // instead. Returns the plaintext code for NewIdentitySection to show once —
  // it's never sent anywhere.
  async function backupWithCode(secret: string): Promise<string> {
    const { recoveryCode, request } = await buildEnvelopeV2({
      secret,
      agentSubject: requireAgentSubject(),
      driveSubject: newDriveSubject.current ?? null,
    });
    await saveRecoverySecret(request);

    return recoveryCode;
  }

  // The backup when the account service offers assisted recovery: wrapped by
  // the account alone, so there is no passkey to register and no code to
  // save, and signing in on any other device opens it. Resolves false when
  // the service does not offer it, so the passkey and code step runs as
  // before.
  async function backupWithAccount(secret: string): Promise<boolean> {
    try {
      const request = await buildEnvelopeWithAssisted({
        secret,
        agentSubject: requireAgentSubject(),
        driveSubject: newDriveSubject.current ?? null,
      });
      await saveRecoverySecret(request);

      return true;
    } catch {
      return false;
    }
  }

  // ─── Restore ("Forgot your secret?") ─────────────────────────────────────
  const [restore, setRestore] = useState<RestoreState>({ phase: 'checking' });
  const returnToPortal =
    !!knownPortalUrl &&
    (fromManaged ||
      createTarget?.kind === 'portal' ||
      restore.phase === 'ready' ||
      restore.phase === 'no-backup');
  // Set when a v1 (password-only) backup is lazily upgraded to envelope v2
  // during a restore — the user must save this new code before continuing,
  // same reveal-once treatment as onboarding's recovery-backup step.
  const [upgradedCode, setUpgradedCode] = useState<string | null>(null);
  const [secretAfterUpgrade, setSecretAfterUpgrade] = useState<string | null>(
    null,
  );
  const [upgradedCodeSaved, setUpgradedCodeSaved] = useState(false);
  /** Accounts that are still on this device: opened with one click, so a
   * backup of one is not what "Sign in" is about. */
  const { accounts: keptAccounts } = useKeptAccounts();
  const isKept = (backup: RecoverySecret) =>
    keptAccounts.some(kept => sameAgentKey(kept.subject, backup.agent_subject));
  /** Accounts this device holds an unlockable backup for. Several means the
   * sign-in step has to ask which one before raising a passkey prompt. */
  const [cachedBackups, setCachedBackups] = useState<RecoverySecret[]>([]);
  const knownAccounts = cachedBackups.filter(backup => !isKept(backup));

  useEffect(() => {
    if (step !== 'signin' && step !== 'welcome') return;

    setCachedBackups(readUnlockableCachedBackups());
  }, [step]);
  // Which unlock affordances this particular backup supports. A v1 blob has
  // neither wrapper kind, so it falls through to the password input.
  const restoreUnlock =
    restore.phase === 'ready'
      ? envelopeWrapperKinds(restore.secret)
      : { hasPasskey: false, hasCode: false };

  /** What the shared unlock form offers for the one backup this device can
   * open. Assisted unlock runs by itself, so it is not a choice. Undefined
   * without such a backup, or when several accounts ask which one first. */
  const unlockOptions =
    restore.phase === 'ready' && knownAccounts.length <= 1
      ? unlockMethods(restore.secret, undefined)
      : undefined;

  // Check for a managed session + stored backup on the sign-in step:
  // a returning user with a passkey should be offered it
  // straight away, not asked to paste an agent secret with recovery hidden
  // behind "Forgot your secret?".
  /**
   * Bumped when this device gains a provider session mid-step (a device link
   * approved elsewhere), so the check below runs again without leaving the
   * step. A page reload would do the same and lose the user's place.
   */
  const [restoreAttempt, setRestoreAttempt] = useState(0);
  /**
   * Opening the backup with the account alone (assisted recovery), which
   * runs by itself as soon as a signed-in account's backup allows it.
   * `needs-sign-in`: the sign-in is too old to unlock with, so the step
   * offers signing in again next to the passkey and the code.
   */
  const [assistedUnlock, setAssistedUnlock] = useState<
    'idle' | 'trying' | 'needs-sign-in'
  >('idle');

  /**
   * The account's own ways in, above the passkey, code and secret: while the
   * account is unlocking the identity by itself, say so; where there is no
   * session, or it is too old to unlock with, offer the account's sign-in,
   * which ends back here signed in.
   */
  // Signed in to an account that has no backup, on a device without the
  // identity: the identity only exists where the account was created.
  const identityElsewhere =
    restore.phase === 'no-backup' &&
    !inviteToken &&
    (restore.elsewhere || !store.getAgent()?.subject) &&
    // Kept on this device after all: the list of kept accounts opens it.
    !keptAccounts.some(
      ({ details }) =>
        restore.email ===
        pickAccountAddress(details?.address, details?.binding?.owner_email),
    );

  const accountOffered =
    !!knownPortalUrl &&
    (restore.phase === 'no-session' ||
      (restore.phase === 'ready' &&
        assistedUnlock !== 'trying' &&
        (!restore.signedIn || assistedUnlock === 'needs-sign-in')));

  function accountSignIn() {
    if (restore.phase === 'ready' && assistedUnlock === 'trying') {
      return <Subtitle key='account'>Unlocking {restore.email}…</Subtitle>;
    }

    if (!accountOffered || !knownPortalUrl) return null;

    const panelProps = {
      portalUrl: knownPortalUrl,
      disabled: loading,
      onSignedIn: () => setRestoreAttempt(n => n + 1),
      initialEmail: restore.phase === 'ready' ? restore.email : undefined,
    };

    return (
      <Column key='account' gap='0.75rem'>
        {assistedUnlock === 'needs-sign-in' ? (
          <Subtitle>
            Sign in again to open your account on this device.
          </Subtitle>
        ) : null}
        {canHoldProviderCookie(knownPortalUrl) ? (
          <AccountSignInPanel
            {...panelProps}
            hidePasskey={restoreUnlock.hasPasskey}
            hideInfo
          />
        ) : (
          <AccountSignInViaBrowser {...panelProps} />
        )}
      </Column>
    );
  }

  /**
   * The account signed in here, when its agent is not the one `agentSubject`
   * names. A pasted secret may simply be another identity the person owns (an
   * older agent, or a local node's), and using it means ending this account's
   * session, which signs them out of the portal too. That is never done
   * without asking (IDENTITY_RECONCILE_SCENARIOS.md scenario 4).
   */
  async function findSecretConflict(
    agentSubject: string,
  ): Promise<SecretAccountConflict | null> {
    const account = await getManagedAccountOrNull();
    if (!account) return null;

    const identity = await accountIdentity();

    // Unreachable, or no identity yet: nothing to replace.
    return 'agent' in identity
      ? secretAccountConflict(
          accountAddress(account),
          identity.agent,
          agentSubject,
        )
      : null;
  }

  /**
   * The user chose the pasted secret over the signed-in account. The reconcile
   * gate would otherwise bounce them straight back here, so the account
   * session is the stale thing now: end it, and say which account that was.
   */
  async function releaseConflictingPortalSession(
    conflict: SecretAccountConflict,
  ) {
    try {
      await endAccountSession();
      toast(`Signed out of ${conflict.email}.`);
    } catch {
      // Already gone, or the control plane is unreachable: nothing to release.
    }
  }

  // Retrying a lookup must not repeat identity migration or ask for a secret.
  const retryWorkspace = useRef<(() => void) | null>(null);
  /** The connect-device step is restoring; a late retry must not unmount it. */
  const restoringWorkspace = useRef(false);
  /** Finishes signing in once the missing drive arrived. */
  const finishWorkspace = useRef<(() => void) | null>(null);
  const [stepRestored, setStepRestored] = useState(false);
  /** Ends the question which server to use, for the attempt that asked it. */
  const serverQuestion = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      retryWorkspace.current = null;
      serverQuestion.current?.abort();
    },
    [],
  );

  async function handleSignInWithSecret(
    secret: string,
    confirmed?: SecretAccountConflict,
  ) {
    setLoading(true);
    setError(undefined);

    try {
      const newAgent = await Agent.fromSecret(secret);

      const conflict =
        confirmed ??
        (newAgent.subject
          ? await withDeadline(
              findSecretConflict(newAgent.subject),
              SIGN_IN_LOOKUP_TIMEOUT_MS,
              null,
            )
          : null);

      if (conflict && !confirmed) {
        setSecretConflict({ ...conflict, secret });
        setStep('secret-conflict');

        return;
      }

      setSecretConflict(null);
      // The identity this browser holds is kept on the device. When it has
      // work, ask before it is left behind (see helpers/bringAlong.ts).
      const switchOutcome = await prepareIdentitySwitch(
        store,
        newAgent.subject,
        drives =>
          new Promise<boolean>(resolve => {
            setBringPrompt({ drives, answer: resolve });
            setStep('bring-along');
          }),
      );
      setBringPrompt(null);
      setWorkspaceStage('identity');
      setStep('opening-workspace');
      setAgent(newAgent);
      await saveAgentToIDB(secret);
      // However they got in — passkey, code, or secret — the device is open
      // again, so start the clock fresh (see deviceLock.ts).
      beat();

      if (conflict) {
        await withDeadline(
          releaseConflictingPortalSession(conflict),
          SIGN_IN_LOOKUP_TIMEOUT_MS,
          undefined,
        );
      }

      await openWorkspace(newAgent, switchOutcome);
    } catch (err) {
      setError(
        err instanceof Error ? err : new Error('Could not parse that secret.'),
      );
      setStep('signin');
    } finally {
      setLoading(false);
    }
  }

  async function openWorkspace(
    newAgent: Agent,
    outcome: SwitchOutcome,
    refresh = false,
    /** The recovery step just read the drive. Asking again, with a deadline,
     *  could send a slow server's drive back to that step, over and over. */
    arrived = false,
  ) {
    let target: string | undefined;
    serverQuestion.current?.abort();
    const { signal } = (serverQuestion.current = new AbortController());
    const current = () => store.getAgent()?.subject === newAgent.subject;

    const retry = () => {
      if (retryWorkspace.current !== retry || !current()) return;
      retryWorkspace.current = null;
      setStep('opening-workspace');
      void openWorkspace(newAgent, outcome, true);
    };

    function offerWorkspaceRecovery(drive?: string, reason?: string) {
      if (!current()) return;
      retryWorkspace.current = retry;

      finishWorkspace.current = () => {
        setStep('opening-workspace');
        void openWorkspace(newAgent, outcome, false, true);
      };

      restoringWorkspace.current = false;
      setMissingDrive(drive);
      setMissingDriveVaultReason(reason);
      setStep('connect-device');
    }

    try {
      // Start the account request alongside the local read. Only a missing
      // workspace needs to wait for it before consulting Cloud Vault.
      const request = signInAccountForRecovery(newAgent);
      const accountReady = withDeadline(
        request,
        SIGN_IN_LOOKUP_TIMEOUT_MS,
        'timeout' as const,
      );

      if (inviteToken) {
        navigate(resumeInviteUrl(inviteToken));

        return;
      }

      // Where this sign-in wants to end up: the drive it came from, or the
      // account's own. One target, so there is one gate below — an early
      // return for the guard case is an early return around the gate.
      //
      // Bounded, because both lookups below ask a server and neither fetch has
      // a timeout of its own. On a device that just restored a secret there may
      // be no server that knows this account — the desktop and Android apps
      // embed their own node, which answers, but not about an account it has
      // never seen. That await never settled, so sign-in sat on "Restoring…"
      // forever on exactly the device that had nothing. Not finding out is
      // already a handled outcome here (both helpers have a "no" answer), and
      // it lands on the connect-device step, which is the screen for a device
      // holding none of your data — including its offer to restore from the
      // vault.
      setWorkspaceStage('local');
      target =
        nextDrive ??
        (await withDeadline(
          fetchPrivateDriveSubject(store, newAgent),
          SIGN_IN_LOOKUP_TIMEOUT_MS,
          undefined,
        ));

      // Resolve hosting before a failed read sends this device to Cloud Vault.
      const desktop = isRunningInTauri();
      const hostedByAccount =
        target && !desktop
          ? await connectHostedDrive(store, target, origin =>
              serverURLStorage.set(origin),
            )
          : false;

      // No account to ask (or it does not know this drive): the secret alone
      // names the drive, and pkarr says which servers announced it. Only
      // when the server in use does not already have it.
      const hosted =
        hostedByAccount ||
        (!desktop &&
          !!target &&
          (await discoverHomeServerForApp(
            store,
            target,
            setBaseURL,
            subject => deviceHasDriveData(store, subject),
            // Signing in again asks again, also after an earlier "Not now". A
            // retry of the same sign-in does not.
            { askAgain: !refresh && !arrived, signal },
          )));

      // Their own home is on this server now: no going back to an earlier one.
      if (target && !nextDrive && !store.isUnhostedDrive(target))
        serverURLStorage.forgetBefore(store.getServerUrl());

      // Check for existing data before creating anything, so a newly writable
      // home is never mistaken for successful recovery of previous content.
      const canRead = (subject: string, reload = hosted || refresh) =>
        withDeadline(
          deviceHasDriveData(store, subject, { refresh: reload }),
          SIGN_IN_LOOKUP_TIMEOUT_MS,
          false,
        );

      // The home a pre-derivation secret was made for. Its data has not moved
      // to the derived home yet — that is what materializing below does, by
      // adopting its drive lists — so the derived subject alone reports "no
      // data" for an account whose workspace is sitting on the very server
      // they just authenticated against. Answering "your data is on another
      // device" there would be false, and it would skip the adoption that
      // makes it true. Costs nothing for accounts that never had one: a
      // secret minted after derivation carries no `initialDrive`.
      const legacyHome = newAgent.initialDrive;

      let hasData =
        !!target &&
        (arrived ||
          (await canRead(target)) ||
          (!!legacyHome &&
            legacyHome !== target &&
            (await canRead(legacyHome))));

      // A device holding nothing may still be one download from holding
      // everything: every account on a managed origin gets an encrypted backup
      // of its drive, so ask the vault before telling the user their data is
      // on another device. Signing in as the account is what unlocks it — the
      // key envelope opens with the agent's signature — so this is the first
      // moment it can happen. Anything short of a restore (no session, no
      // backup, an empty one, a failure) falls through to the connect-device
      // step, which looks further than this one drive and tries once more.
      // Why the vault had nothing, for the connect-device step to show. Five
      // different situations answer `no-backup`; a screen that says only
      // "your data is on another device" hides which one this is.
      let vaultReason: string | undefined;
      let restored: VaultRestoreOutcome | undefined;

      if (!hasData && target && !keyOnly) {
        setRestoreFraction(null);
        setWorkspaceStage('backup');
        const account = await accountReady;
        if (store.getAgent()?.subject !== newAgent.subject) return;

        // Desktop uses a temporary route for this drive. The account becoming
        // available invalidates earlier routes. Resolve only after it settles,
        // before restoring a Vault copy or provisioning a new home.
        if (desktop && (await connectHostedDrive(store, target, () => {}))) {
          if (!current()) return;

          if (!(await canRead(target, false))) {
            offerWorkspaceRecovery(target);

            return;
          }

          hasData = true;
        }

        if (!current()) return;

        if (!hasData) {
          // A blocked or slow account request used to look like "no backup":
          // the cached signed-out result won the race and we created an empty
          // home before the existing one could be restored.
          const unanswered = account === 'unavailable' || account === 'timeout';

          if (!unanswered) {
            const vault = await restoreHomeFromVault(
              store,
              target,
              account === 'signed-in',
              current,
              subject => canRead(subject, false),
              setRestoreFraction,
            );

            if (vault === 'stale') return;

            if (vault === 'recover') {
              offerWorkspaceRecovery(target);

              return;
            }

            ({ hasData, restored, vaultReason } = vault);
          }

          // Last, because a server that only the public record of the drive
          // names can have an older copy than the backup.
          if (!hasData && desktop) {
            hasData =
              (await connectDesktopRecordedHome(store, target, {
                askAgain: !refresh && !arrived,
                signal,
              })) && (await canRead(target, true));
            if (signal.aborted) return;
          }

          if (!hasData && unanswered) {
            offerWorkspaceRecovery(target);

            if (account === 'timeout' && desktop) {
              // A late successful unlock can resume this attempt once. Navigating
              // away or clicking Retry invalidates this continuation.
              void request
                .then(result => {
                  if (result === 'signed-in' && !restoringWorkspace.current)
                    retry();
                })
                .catch(() => undefined);
            }

            return;
          }
        }
      }

      if (!current()) return;

      // On an origin with no node no server hosts the account's drive — a
      // restored one exactly like one made here, and one whose data has not
      // arrived yet just as much: it is still the place this identity writes
      // to. Without this every commit would park in the outbox waiting for a
      // server that is not coming. The agent's own subject is deliberately
      // not registered: `fetchPrivateDriveSubject` answers an unhosted agent
      // with its secret's `initialDrive`, which for an account made elsewhere
      // is that server's URL, and handing that to `setDrive` moves the app.
      //
      // A link can ask for any resource (`next`), not only a drive. Its drive
      // is the one stamped on it: taken for a drive itself, an article got the
      // sidebar and listed its own children there.
      const linked =
        nextDrive && hasData
          ? await store.getResource(nextDrive).catch(() => undefined)
          : undefined;
      const drive = (linked && stampedDrive(linked, nextDrive)) ?? target;
      if (!current()) return;

      if (drive && isOriginWithoutNode(store.getServerUrl())) {
        store.registerUnhostedDrive(drive);
      }

      if (!(keyOnly && viewedDrive)) setDrive(drive ?? '');

      // After "Not now" to a server that has this drive, a new empty one would
      // hide that: a next sign-in finds it and looks no further.
      const elsewhere =
        !!target &&
        !!newAgent.subject &&
        serverURLStorage.getDeclined(newAgent.subject, target).length > 0;

      // Recover first, but connecting a device is optional for the identity's
      // own home. A foreign requested workspace must never be synthesized.
      const home =
        !hasData && target && !keyOnly && !elsewhere
          ? await openPrivateHome(store, target, restored)
          : undefined;

      // The drives brought along are listed in the home, so only once it is here.
      const listBroughtAlong = async () => {
        if (outcome === 'brought' && newAgent.subject && drive)
          await applyBroughtAlong(store, newAgent.subject, drive);
      };

      if (home) {
        if (home === 'created') privateHomeNudge();
        await listBroughtAlong();
        navigate(returnPath ?? constructOpenURL(target!));
      } else if (hasData) {
        // The home drive is derived from the key rather than looked up, so
        // nothing else will ever write it — `fetchPrivateDriveSubject` above
        // computes the subject but does not materialize it. Signing in is the
        // one deliberate moment to do it; leaving it to whichever render-time
        // resolver asked first is what let a bad derivation mint hundreds of
        // drives instead of one.
        //
        // Here it usually finds the drive the gate just read and returns it
        // untouched — but that path still seeds the switcher list and adopts
        // drives from an older, pre-derivation home, which is why it runs on
        // the "we have it" branch rather than only on the "we don't" one. It
        // must not run before the gate: a drive written a moment ago is not
        // evidence that this device has the account's data.
        const complete = restored?.status !== 'partial';
        const homeReady = withDeadline(
          store
            .ensurePrivateDrive()
            .then(() => undefined)
            // Without a link, the personal drive is the one that just opened:
            // only the update of its list of drives failed, and the next
            // sign-in does that again. With a link there may be none yet.
            .catch(cause => {
              if (!current() || !nextDrive) return;
              store.notifyError(
                new Error('Could not prepare your personal drive.', { cause }),
              );
            }),
          SIGN_IN_LOOKUP_TIMEOUT_MS,
          undefined,
        ).then(() => {
          // Every account gets a backup, not only the ones onboarding made
          // here: this is the one moment an existing account is known to be on
          // a device that holds its data. Not awaited: the first pass seals
          // the whole drive, and sign-in should not wait on an upload. Not the
          // drive of a link: it can be somebody else's.
          if (current() && complete && !nextDrive)
            void ensureVaultBackup(store, drive!);
        });

        // It writes, which waits for the local database to open. What this
        // sign-in opens can be read already, so only a list waits for it.
        if (outcome === 'brought') {
          await homeReady;
          await listBroughtAlong();
        }

        navigate(returnPath ?? constructOpenURL(target!));
      } else if (keyOnly && returnPath) {
        // Passkey management needs the key, not a downloaded copy of the drive.
        navigate(returnPath);
      } else {
        offerWorkspaceRecovery(target, vaultReason);
      }
    } catch (err) {
      // A failure opening the drive (for example saving the legacy profile
      // pointer) cannot be resolved by asking for the same secret again.
      offerWorkspaceRecovery(
        target,
        err instanceof Error ? err.message : undefined,
      );
    }
  }

  useEffect(() => {
    if (step !== 'signin') return;
    let cancelled = false;
    setRestore({ phase: 'checking' });
    setError(undefined);

    void (async () => {
      try {
        // The backup is checked *before* the session, deliberately: this
        // device may hold a cached copy of the ciphertext, in which case a
        // passkey alone gets the user back in — no email, no network. Only
        // when there's nothing to unlock does the portal session matter.
        let unknown: unknown;
        const lookup = Promise.all([
          getManagedAccountOrNull(),
          getUnlockableRecoverySecret().catch(err => {
            unknown = err;

            return null;
          }),
        ]);
        // The form waits for this where an identity is held, so not forever.
        const [account, secret] = heldAtSignIn
          ? await withDeadline(lookup, SIGN_IN_LOOKUP_TIMEOUT_MS, [null, null])
          : await lookup;

        if (cancelled) return;

        // This browser already holds the account's own identity: nothing to
        // unlock. Another one than the account's still gets the form.
        if (
          account &&
          secret &&
          heldAtSignIn &&
          sameAgentKey(secret.agent_subject, heldAtSignIn)
        ) {
          continueWithHeldAgent();

          return;
        }

        // Without a session the backup is one cached here. That of an account
        // still on this device has its own button.
        const forKept =
          !account &&
          !!secret &&
          (await listKeptAccounts()).some(kept =>
            sameAgentKey(kept.subject, secret.agent_subject),
          );

        if (cancelled) return;

        if (secret && !forKept) {
          setRestore({
            phase: 'ready',
            secret,
            signedIn: !!account,
            email: account
              ? accountAddress(account)
              : (secret.owner_address ?? secret.owner_email),
          });

          if (unlockMethods(secret, account?.email)[0] === 'assisted') {
            setAssistedUnlock('trying');

            try {
              const plaintext = await unlockBackup(secret, 'assisted');
              if (cancelled) return;
              await handleSignInWithSecret(plaintext);
            } catch (err) {
              if (!cancelled) {
                setAssistedUnlock(
                  err instanceof FreshSignInRequiredError
                    ? 'needs-sign-in'
                    : 'idle',
                );
              }
            }
          }

          return;
        }

        const held = store.getAgent()?.subject;
        const elsewhere =
          !!account &&
          !!held &&
          !unknown &&
          needsIdentityChoice(
            await evaluateIdentityReconciliation(held),
            agent => store.isUnhostedDrive(agent),
          );
        if (cancelled) return;

        // Signed in, nothing to unlock, and this browser already holds an
        // unlocked identity (the "Continue in the browser" case after the
        // email link): the form would only dead-end. Go into the app, where
        // the reconcile gate adopts that identity and backs it up.
        if (
          account?.email &&
          !nextDrive &&
          !inviteToken &&
          held &&
          !elsewhere
        ) {
          const drive = store.getDrive();
          navigate(returnPath ?? (drive ? constructOpenURL(drive) : '/'));

          return;
        }

        // Could not look is not the same as nothing there.
        if (account?.email && unknown) {
          setRestore({ phase: 'no-session' });
          setError(
            unknown instanceof Error
              ? unknown
              : new Error('Could not load encrypted recovery backup.'),
          );

          return;
        }

        setRestore(
          account?.email
            ? { phase: 'no-backup', email: accountAddress(account), elsewhere }
            : { phase: 'no-session' },
        );
      } catch {
        if (!cancelled) setRestore({ phase: 'no-session' });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [step, restoreAttempt]);

  /**
   * Unlock a backup with its passkey — one prompt, no typing. Returns whether
   * it worked, so callers can fall through to another route if not.
   */
  async function unlockWithPasskey(backup: RecoverySecret): Promise<boolean> {
    if (loading) return false;

    setLoading(true);
    setError(undefined);

    try {
      const secret = await unlockBackup(backup, 'passkey');
      await handleSignInWithSecret(secret);

      return true;
    } catch (err) {
      setError(
        err instanceof Error
          ? err
          : new Error('Could not unlock with your passkey.'),
      );

      return false;
    } finally {
      setLoading(false);
    }
  }

  /**
   * Start without an account: a real key on this device and its own drive,
   * opened at once. No profile, secret or email; those come later, if wanted.
   */
  async function handleGetStarted() {
    setError(undefined);
    setWorkspaceStage('setup');
    setStep('opening-workspace');

    try {
      // Signed in already, for example on the account's website: open that
      // account. A new identity next to it would show its address, but none of
      // its drives. Only an account that has no identity yet gets this one.
      if (await signedInWithIdentity()) {
        setStep('signin');

        return;
      }

      const { agent, drive } = await startLocalIdentity(store);
      let open: { drive: string; landing?: string } = { drive };

      try {
        open = await startWelcomeDrive(
          store,
          drive,
          // A guest gets the AI tasks too: they start with registering.
          practiceTasks(true, enableAI || needsAccountForAI),
        );
      } catch (e) {
        // Never block starting: the personal drive is there and works.
        console.error('Could not create the welcome drive', e);
      }

      setAgent(agent);
      setDrive(open.drive);
      // Its Start here document, which says what to try first and, on a phone,
      // where the menu is. Without a Welcome drive, the personal drive's page.
      navigate(returnPath ?? constructOpenURL(open.landing ?? open.drive));
    } catch (err) {
      setError(asError(err));
      setStep('welcome');
    }
  }

  /**
   * "Sign in" tries the passkey straight away when this device holds exactly
   * one account, so the common case is a single click → fingerprint → in,
   * with no intermediate screen. Several accounts means we can't know which,
   * so the sign-in step shows a picker instead of guessing. Anything else (no
   * passkey here, cancelled, wrong device) falls through to the form, which
   * still offers the passkey as an explicit retry.
   *
   * The cache is read at click time: WebAuthn needs a transient user gesture,
   * so the prompt has to be raised from inside the handler.
   */
  async function handleSignInClick() {
    setError(undefined);

    const unlockable = readUnlockableCachedBackups().filter(b => !isKept(b));

    if (unlockable.length === 1 && (await unlockWithPasskey(unlockable[0]))) {
      return;
    }

    setStep('signin');
  }

  async function handleRestore(method: UnlockMethod, input?: string) {
    if (restore.phase !== 'ready' || loading) return;

    if (method === 'passkey') {
      await unlockWithPasskey(restore.secret);

      return;
    }

    setLoading(true);
    setError(undefined);

    try {
      // v2 codes are normalized inside the decrypt, so the raw input is
      // passed through; a v1 password is used verbatim (it's user-chosen).
      const secret = await unlockBackup(restore.secret, method, input);

      if (method !== 'password') {
        // Reuse the normal sign-in path: parses the secret, sets the agent,
        // and navigates to the user's home drive.
        await handleSignInWithSecret(secret);

        return;
      }

      // v1 backup, successfully decrypted: nudge it onto envelope v2 now
      // that we have the plaintext secret in hand. Best-effort — a failure
      // here must never block the sign-in that already succeeded, since the
      // v1 backup stays readable indefinitely either way.
      try {
        const { recoveryCode } = await upgradeToEnvelopeV2({
          secret,
          agentSubject: restore.secret.agent_subject,
          driveSubject: restore.secret.drive_subject,
          userName: restore.email,
        });

        if (recoveryCode === null) {
          // Upgraded onto a passkey — there's nothing to show, so don't
          // interrupt the restore with a screen that says so.
          await handleSignInWithSecret(secret);

          return;
        }

        setUpgradedCode(recoveryCode);
        setSecretAfterUpgrade(secret);
        setStep('restore-upgraded');
      } catch {
        await handleSignInWithSecret(secret);
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err
          : new Error('Could not restore your account.'),
      );
    } finally {
      setLoading(false);
    }
  }

  /**
   * Sign in as soon as the field holds a usable secret.
   *
   * A secret either parses or it doesn't, so a Continue button only adds a
   * click. Validation is silent while typing — every prefix of a valid secret
   * is invalid, and flashing an error on each keystroke is noise. The error
   * appears on blur or Enter, once the user has actually finished.
   *
   * Note this is parse-based, not timer-based: an earlier version auto-submitted
   * 150ms after any change, which fired spurious attempts mid-typing and raced
   * the button. Nothing here is scheduled.
   */
  async function trySecret(value: string, showError = false) {
    let trimmed = value.trim();

    if (loading) return;

    if (!trimmed) {
      setSecretError(undefined);

      return;
    }

    if (!isAgentSecret(trimmed)) {
      setSecretError(
        showError ? 'That doesn’t look like a valid agent secret.' : undefined,
      );

      return;
    }

    setSecretError(undefined);
    // Sign in with, and so store, the canonical spelling: a paste can carry
    // quotes, wrapped lines or zero-width characters.
    trimmed = normalizeSecret(trimmed);
    await handleSignInWithSecret(trimmed);
  }

  const unlockForm = (
    <UnlockBackupForm
      key='unlock'
      methods={unlockOptions ?? ['secret']}
      busy={loading}
      error={secretError ?? error?.message}
      onUnlock={(method, input) =>
        unlockOptions && method !== 'secret'
          ? void handleRestore(method, input)
          : void trySecret(input ?? '', true)
      }
    />
  );

  return (
    // In a browser that cannot store a drive, signing in to one a server
    // hosts still works, so the storage card offers that way in.
    <Shell onSignIn={() => void handleSignInClick()}>
      {(step === 'welcome' && !createTarget) ||
      (step === 'signin' && heldAtSignIn && restore.phase === 'checking') ? (
        <MarkLoading caption='Loading your account…' holdSplash />
      ) : step === 'opening-workspace' &&
        workspaceStage === 'backup' &&
        restoreFraction !== null ? (
        <RestoringWorkspace fraction={restoreFraction} />
      ) : step === 'opening-workspace' ? (
        <MarkLoading
          caption={
            workspaceStage === 'setup'
              ? 'Setting up your workspace on this device…'
              : workspaceStage === 'identity'
                ? 'Your secret was accepted. Preparing this device…'
                : workspaceStage === 'local'
                  ? 'Checking for your workspace on this device…'
                  : 'Checking whether your account has a backup to restore…'
          }
        />
      ) : step === 'welcome' ? (
        <Swap key='welcome'>
          <Landing>
            <VisuallyHidden as='h1' key='heading'>
              {PRODUCT_NAME}
            </VisuallyHidden>
            <Mark key='mark' size='6.5rem' />
            {/* alt='' because the heading above already names the app. */}
            <AtomicServerLogo key='logo' alt='' />
            <Subtitle key='tagline'>
              Your documents, tables and chats. On your devices, synced when you
              want.
            </Subtitle>
            <ButtonStack key='buttons'>
              <KeptAccountList key='kept' disabled={loading} />
              {/* A node with an owner has nowhere to put a new account, so
                  offering one would be offering a dead end. Sign in and invites
                  still work, and are what someone arriving here actually needs.
                  Guarded rather than always-rendered: on every other node this
                  subtree must not exist at all. */}
              {createTarget?.kind === 'unavailable' ? (
                <Subtitle key='owned'>
                  This server is run by one person for their own data. You can
                  sign in, or open a drive you were invited to.
                </Subtitle>
              ) : (
                <PillButton
                  key='start'
                  type='button'
                  disabled={!createTarget || loading}
                  onClick={() => void handleGetStarted()}
                >
                  Get started
                </PillButton>
              )}
              <PillButton
                key='signin'
                type='button'
                subtle
                disabled={loading}
                onClick={handleSignInClick}
              >
                {loading ? 'Waiting for your passkey…' : 'Sign in'}
              </PillButton>
            </ButtonStack>
            <PasskeyWaiting key='waiting' />
            {/* Below the buttons on purpose: what this node offers comes
                first, and this is the consolation for someone it cannot
                help. Plain links, no icon — an aside, not a third choice
                competing with Sign in. */}
            {createTarget?.kind === 'unavailable' ? (
              <OwnedElsewhere key='elsewhere'>
                <HostingHint reason='own-server' />
              </OwnedElsewhere>
            ) : null}
            {error ? (
              <ErrorText key='error' role='alert'>
                {error.message}
              </ErrorText>
            ) : null}
          </Landing>
        </Swap>
      ) : step === 'signin' ? (
        <Swap key='signin'>
          <Page>
            {identityElsewhere ? (
              <Title key='title'>Continue where you started</Title>
            ) : (
              <Title key='title'>
                {nextDrive ? 'Unlock this drive' : 'Sign in'}
              </Title>
            )}
            {identityElsewhere ? (
              // One instruction, not a paragraph: nearly everyone here
              // never saw a secret, so the way forward is the device that
              // holds the identity. The secret field stays one click away.
              <Subtitle key='elsewhere'>
                {restore.email} has no identity on this device. Open Atomic on
                the device where you created the account.
              </Subtitle>
            ) : null}
            <Subtitle key='subtitle'>
              {identityElsewhere ? null : nextDrive &&
                !restoreUnlock.hasPasskey ? (
                <>
                  Enter your agent secret to unlock this drive on this device.
                </>
              ) : accountOffered ? null : unlockOptions ? (
                'Use your passkey, recovery code or secret.'
              ) : (
                'Paste your secret.'
              )}
            </Subtitle>

            {keptAccounts.length > 0 && !identityElsewhere && !nextDrive ? (
              <Column key='kept' gap='0.75rem'>
                <KeptAccountList disabled={loading} />
                <OtherWaysLabel>or sign in to another account</OtherWaysLabel>
              </Column>
            ) : null}

            {accountSignIn()}

            {/* Several accounts on this machine: ask which, rather than
                    guessing and raising a prompt for the wrong one. */}
            {knownAccounts.length > 1 ? (
              <Column key='accounts' gap='0.75rem'>
                <Subtitle>Continue as</Subtitle>
                {knownAccounts.map(account => {
                  const address = account.owner_address ?? account.owner_email;
                  // The same address twice is two identities of one
                  // account, from before the newer backup replaced the
                  // older. Say which is which, and let the stale one go.
                  const repeated =
                    knownAccounts.filter(
                      other =>
                        (other.owner_address ?? other.owner_email) === address,
                    ).length > 1;

                  return (
                    <AccountChoice key={account.agent_subject}>
                      <Button
                        type='button'
                        subtle
                        disabled={loading}
                        onClick={() => unlockWithPasskey(account)}
                        data-test='account-choice'
                      >
                        <AccountLabel>
                          {address}
                          {repeated && (
                            <AccountDetail>
                              {`Saved ${new Date(account.updated_at || account.created_at).toLocaleDateString()}, identity …${account.agent_subject.slice(-6)}`}
                            </AccountDetail>
                          )}
                        </AccountLabel>
                      </Button>
                      <IconButton
                        title={`Forget ${address} on this device`}
                        disabled={loading}
                        onClick={() => {
                          forgetCachedRecoverySecret(account.agent_subject);
                          setCachedBackups(readUnlockableCachedBackups());
                        }}
                      >
                        <FaXmark />
                      </IconButton>
                    </AccountChoice>
                  );
                })}
                <OtherWaysLabel>or sign in another way</OtherWaysLabel>
              </Column>
            ) : null}

            {restore.phase === 'no-backup' && inviteToken ? (
              // The portal sends an invitee here whenever it cannot rule
              // out an earlier identity. With nothing to restore, the
              // invitation still wants an account to land in.
              <Column key='no-backup-invite' gap='0.75rem'>
                <p key='copy'>
                  {`There is nothing to restore for ${restore.email} yet. Create your account to accept the invitation.`}
                </p>
                <Button
                  key='create-invited'
                  type='button'
                  onClick={() => {
                    const url = new URL(window.location.href);
                    url.searchParams.set('from_portal', 'true');
                    url.searchParams.set('email', restore.email);
                    // A reload, because the managed create flow is read
                    // from the URL on mount.
                    window.location.assign(url.toString());
                  }}
                >
                  Create account and accept
                </Button>
              </Column>
            ) : null}

            {/* The same passkey button and code-or-secret field as the
                    send-identity page. Without a backup this device can open,
                    it is just the field, for the agent secret. */}
            {/* Two headed sections, the account and this device's own
                    ways in, rather than a chain of "or"s. */}
            {accountOffered ? (
              <AccountHeading key='or-secret'>
                {unlockOptions ? (
                  <>Passkey, recovery code or secret</>
                ) : (
                  <>Your secret</>
                )}
              </AccountHeading>
            ) : null}
            {identityElsewhere ? (
              <Column key='unlock' gap='0.75rem'>
                <Details title='I have my secret' noIndent>
                  {unlockForm}
                </Details>
                {/* The way on for someone who wants to start anew. */}
                {store.getAgent()?.subject ? null : (
                  <Button
                    type='button'
                    subtle
                    onClick={() =>
                      void endAccountSession().finally(() => setStep('welcome'))
                    }
                  >
                    Sign out
                  </Button>
                )}
              </Column>
            ) : (
              unlockForm
            )}
            {/* The account panel above shows its own. */}
            {loading ? <PasskeyWaiting key='waiting' /> : null}
            {restoreUnlock.hasPasskey && !restoreUnlock.hasCode ? (
              <PasskeyOnlyHint key='passkey-only' />
            ) : null}
            {nextDrive && !returnToPortal ? (
              // The sign-in guard (ErrorPage → here with `next`) can't
              // tell a returning user on a new device from a total
              // stranger who's never had an account — both hit an
              // unauthorized private resource the same way. Without
              // this, a stranger has no visible path forward besides
              // "Back" (not obvious it leads to account creation).
              <Button
                key='create'
                type='button'
                subtle
                disabled={!createTarget || createTarget.kind === 'unavailable'}
                onClick={() => {
                  if (!createTarget || createTarget.kind === 'unavailable')
                    return;
                  setError(undefined);

                  if (createTarget.kind === 'portal') {
                    const url = safePortalUrl(createTarget.url);

                    if (url) {
                      if (isRunningInTauri()) void openExternal(url);
                      else window.location.assign(url);
                    }
                  } else {
                    setStep('create');
                  }
                }}
              >
                Create account
              </Button>
            ) : null}
            <FooterBar key='footer'>
              <Button
                key='back'
                type='button'
                subtle
                onClick={() => {
                  setError(undefined);

                  if (returnToPortal && knownPortalUrl && !isRunningInTauri()) {
                    window.location.assign(
                      new URL('/dashboard', knownPortalUrl).toString(),
                    );
                  } else {
                    setStep('welcome');
                  }
                }}
              >
                <BackLabel>
                  <FaArrowLeft key='icon' aria-hidden />
                  Back
                </BackLabel>
              </Button>
              <StepDotsSlot key='dots' ref={stepDotsSlotRef} />
            </FooterBar>
          </Page>
        </Swap>
      ) : step === 'connect-device' ? (
        <Swap key='connect-device'>
          <ConnectDeviceStep
            drive={missingDrive}
            vaultReason={missingDriveVaultReason}
            portalUrl={knownPortalUrl}
            onRetry={() => retryWorkspace.current?.()}
            autoRestore={!stepRestored}
            onRestoring={running => {
              restoringWorkspace.current = running;
              setStepRestored(true);
            }}
            onConnected={target => {
              retryWorkspace.current = null;

              // The drive this sign-in was for: do the rest of it too, such
              // as the drive list and the backup.
              if (missingDrive && sameDrive(target, missingDrive)) {
                finishWorkspace.current?.();

                return;
              }

              setDrive(target);
              navigate(returnPath ?? constructOpenURL(target));
            }}
            onSkip={() => {
              retryWorkspace.current = null;
              // A deferral, not a dead end: the Sync page offers the same
              // route from its "data is on another device" card.
              //
              // Never into the drive itself, even though we can name it —
              // that is the empty shell this step exists to keep people out
              // of, and arriving in it by pressing Skip makes it look like
              // the workspace came back empty.
              navigate(paths.sync);
            }}
          />
        </Swap>
      ) : step === 'secret-conflict' && secretConflict ? (
        <Swap key='secret-conflict'>
          <Page>
            <Title key='title'>This secret is for a different account</Title>
            {/* prettier-ignore */}
            <p key='copy'>
              You&apos;re signed in as {secretConflict.email}, but the secret
              you entered opens another agent. Using it signs you out
              of {secretConflict.email} on {PRODUCT_NAME}.
            </p>
            <AgentList key='agents'>
              <dt>{secretConflict.email}</dt>
              <dd>{shortDid(secretConflict.accountAgent)}</dd>
              <dt>This secret</dt>
              <dd>{shortDid(secretConflict.secretAgent)}</dd>
            </AgentList>
            <Button
              key='keep'
              type='button'
              disabled={loading}
              data-test='secret-conflict-keep'
              onClick={() => {
                if (secretConflict.portalHandoff) {
                  continueWithHeldAgent();

                  return;
                }

                setSecretConflict(null);
                setStep('signin');
              }}
            >
              {`Stay signed in as ${secretConflict.email}`}
            </Button>
            <Button
              key='replace'
              type='button'
              subtle
              disabled={loading}
              data-test='secret-conflict-replace'
              onClick={() => {
                if (secretConflict.portalHandoff) {
                  // The portal's identity, made as before: this one is
                  // kept on the device (see NewIdentitySection).
                  setSecretConflict(null);
                  setStep('create');

                  return;
                }

                void handleSignInWithSecret(
                  secretConflict.secret,
                  secretConflict,
                );
              }}
            >
              Use this secret and sign out
            </Button>
          </Page>
        </Swap>
      ) : step === 'bring-along' && bringPrompt ? (
        <Swap key='bring-along'>
          <Page data-testid='bring-along'>
            <Title key='title'>
              Add your work from this browser to your account?
            </Title>
            <p key='copy'>
              Your account gets access to it. Nothing is copied or deleted.
            </p>
            {bringPrompt.drives.length > 0 && (
              <Column key='drives' gap='0.5rem'>
                {bringPrompt.drives.map(drive => (
                  <ResourceRow key={drive} subject={drive} />
                ))}
              </Column>
            )}
            <Button
              key='bring'
              type='button'
              data-testid='bring-along-yes'
              onClick={() => bringPrompt.answer(true)}
            >
              Add to my account
            </Button>
            <Button
              key='leave'
              type='button'
              subtle
              data-testid='bring-along-no'
              onClick={() => bringPrompt.answer(false)}
            >
              Don&apos;t add, keep it in this browser only
            </Button>
          </Page>
        </Swap>
      ) : step === 'restore-upgraded' ? (
        <Swap key='restore-upgraded'>
          <Page>
            <Title key='title'>Save your new recovery code</Title>
            <p key='copy'>
              We&apos;ve replaced your old recovery password with a stronger
              generated code. Keep it somewhere safe — you&apos;ll need it, plus
              your email, to get back in. We can&apos;t show it again, but you
              can generate a new one from Settings any time.
            </p>
            <CodeBlock
              key='code'
              className='recovery-code-block'
              wordWrap
              content={upgradedCode ?? ''}
              onCopy={() => setUpgradedCodeSaved(true)}
            />
            {upgradedCodeSaved ? (
              <Button
                key='continue'
                type='button'
                onClick={() => {
                  if (secretAfterUpgrade) {
                    void handleSignInWithSecret(secretAfterUpgrade);
                  }
                }}
              >
                Yes, I&apos;ve stored it safely
              </Button>
            ) : (
              <Button key='disabled' disabled>
                Copy the code to continue
              </Button>
            )}
            <FooterBar key='footer'>
              <StepDotsSlot key='dots' ref={stepDotsSlotRef} />
            </FooterBar>
          </Page>
        </Swap>
      ) : (
        <Swap key='create'>
          <Page>
            {fromManaged && !managedReady ? (
              <p>Setting up your account…</p>
            ) : (
              <NewIdentitySection
                autoStart
                navigateToDrive={!inviteToken}
                // Already saved and confirmed on the portal.
                verifySecret={!presetKeys}
                presetKeys={presetKeys}
                stepIndicatorPortal={stepDotsSlotRef.current}
                defaultProfileName={managedUsername}
                offerRecoveryBackup={fromManaged}
                onBackupWithPasskey={
                  fromManaged ? backupWithPasskey : undefined
                }
                onBackupWithCode={fromManaged ? backupWithCode : undefined}
                onBackupWithAccount={
                  fromManaged ? backupWithAccount : undefined
                }
                onAfterCreate={fromManaged ? enableEncryptedBackup : undefined}
                onDone={() => {
                  if (inviteToken) navigate(resumeInviteUrl(inviteToken));
                }}
              />
            )}
            <FooterBar key='footer'>
              <Button
                key='back'
                subtle
                type='button'
                onClick={() => {
                  if (knownPortalUrl && !isRunningInTauri()) {
                    window.location.assign(
                      new URL('/dashboard', knownPortalUrl).toString(),
                    );
                  } else {
                    setStep('welcome');
                  }
                }}
              >
                <BackLabel>
                  <FaArrowLeft key='icon' aria-hidden />
                  Back
                </BackLabel>
              </Button>
              <StepDotsSlot key='dots' ref={stepDotsSlotRef} />
            </FooterBar>
          </Page>
        </Swap>
      )}
    </Shell>
  );
}

/** Grows to the page's height, so a landing in it can sit in the middle. */
const Swap = styled.div`
  flex: 1 0 auto;
  display: flex;
  flex-direction: column;
  width: 100%;
  animation: ${swapIn} 220ms ease-out;

  /* A packaged macOS WebView can leave entry animations at time zero while
     its window is not foregrounded. That makes the whole flow transparent. */
  ${isRunningInTauri() && 'animation: none;'}

  @media (prefers-reduced-motion: reduce) {
    animation: none;
  }
`;

/**
 * The inline lockup, not an `<img>` of /logo.svg: that file carries an 8px
 * white keyline for placement on photos, which a dark-mode
 * `filter: brightness(0) invert(1)` cannot undo — it bloats the glyphs, closes
 * their counters and flattens the orb's gradient to white. The component inks
 * itself from the dark-mode setting instead.
 */
const AtomicServerLogo = styled(Logo)`
  width: min(20rem, 78vw);
  height: auto;
  display: block;
  margin-top: ${p => p.theme.size(4)};
`;

const OwnedElsewhere = styled.p`
  margin: 0;
  width: 100%;
  text-align: center;
  /* pretty, not balance: balancing squeezed this to half the available
     width and split a link across two lines. */
  text-wrap: pretty;
  color: ${p => p.theme.colors.textLight};
  font-size: 0.85rem;
`;

/**
 * Shown under the passkey button when the backup has no recovery-code
 * wrapper — the shape onboarding leaves behind by default. Without this the
 * code button simply did not render, and someone on a browser their passkey
 * never synced to (Firefox next to Safari on the same laptop) was left with a
 * passkey prompt that finds nothing and a field for an agent secret they were
 * never shown. Says where the way out is, since the guard itself cannot add a
 * code: that is a write to the backup, which needs the passkey that is
 * missing here.
 */
function PasskeyOnlyHint(): React.JSX.Element {
  return (
    <OwnedElsewhere data-testid='passkey-only-hint'>
      Only your passkey opens this account. If it isn&apos;t on this device,
      unlock on the one where you set it up and add a recovery code under
      Settings — that gets you in anywhere.
    </OwnedElsewhere>
  );
}

/** The two agents a secret conflict is about, so the choice is concrete. */
const AgentList = styled.dl`
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 0.25rem 1rem;
  margin: 0;
  font-size: 0.85rem;

  & dt {
    color: ${p => p.theme.colors.textLight};
  }

  & dd {
    margin: 0;
    font-family: monospace;
    overflow-wrap: anywhere;
  }
`;

const AccountChoice = styled.div`
  display: flex;
  align-items: center;
  gap: 0.5rem;

  & > button:first-child {
    flex: 1;
    min-width: 0;
  }
`;

const AccountLabel = styled.span`
  display: flex;
  flex-direction: column;
  align-items: center;
  min-width: 0;
  overflow-wrap: anywhere;
`;

const AccountDetail = styled.small`
  display: block;
  color: ${p => p.theme.colors.textLight};
`;

const AccountHeading = styled.span`
  font-weight: 600;
`;

const OtherWaysLabel = styled.span`
  display: flex;
  align-items: center;
  gap: 0.75rem;
  color: ${p => p.theme.colors.textLight};
  font-size: 0.85rem;

  &::before,
  &::after {
    content: '';
    flex: 1;
    border-top: 1px solid ${p => p.theme.colors.bg2};
  }
`;

const StepDotsSlot = styled.div`
  min-height: 1.25rem;

  & [data-step-dots='true'] {
    display: flex;
    justify-content: center;
    gap: 6px;
  }
`;

/** The `#secret=` the portal hands over after a secret sign-up. The app entry
 * already took it out of the URL (before error reporting started). */
function takePresetKeys():
  | { privateKey: string; agentSubject: string }
  | undefined {
  const secret = takeSecretFragment();

  if (!secret) return undefined;

  try {
    const { privateKey, subject } = decodeSecret(secret);

    return subject ? { privateKey, agentSubject: subject } : undefined;
  } catch {
    return undefined;
  }
}
