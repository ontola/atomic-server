import { driveDisplayMetadata } from './driveDisplayMetadata';
import {
  StoreEvents,
  canonicalizeScheme,
  isNotFound,
  pageDatabaseOf,
  pageRequestSignal,
  type Store,
  type Resource,
} from '@tomic/lib';
import {
  VaultSessionEndedError,
  VaultTimeoutError,
  agentVaultProof,
  canEnrollVault,
  canRestoreVaultEnrollment,
  getVaultState,
  findVaultEnrollment,
  listVaultDrives,
  pullDrive,
  recoverDriveKey,
  restoreDrive,
  restoreDriveFiles,
  mergeImportedIntoStore,
  runVaultBackup,
  setUpVaultForDrive,
  setVaultBackupProblem,
  VaultObjectTooLargeError,
  withVaultLock,
  type BackupOutcome,
  type BlobRestoreOutcome,
  type DriveKeyHandle,
  type RestoreOutcome,
  type VaultCapableDb,
  type VaultDriveState,
  type VaultKeyOps,
  type VaultLockHold,
} from './vault';
import { loadVaultKeyOps } from './vaultKeyOps';
import { fetchPinnedReleases } from './vaultReleases';
import {
  getManagedAccount,
  onManagedLogout,
  onManagedSessionChanged,
} from './session';
import { accountMayBackUp } from './reconcile';
import {
  incompleteRestoreMessage,
  reportIncompleteRestore,
} from './incompleteRestore';
import { nodeVault } from './nodeVault';
import { getLocalServerOrigin, isRunningInTauri } from '../tauri';
import { isHostedDistribution } from '../managedServer';
import { getManagedApiBase } from './api';
import { canHoldProviderCookie } from './providerCookie';
import {
  deviceHasDriveData,
  embeddedNodeHasDrive,
  keepUnhostedRestoreLocal,
  reopenRestoredDrive,
} from '../driveData';
import {
  isDatabaseBlocked,
  onDatabaseBlockedChanged,
} from '../databaseBlocked';
import {
  clearDriveTransferFailure,
  failDriveTransfer,
  hasDriveTransfer,
  noteDriveTransferProgress,
  planDriveTransfers,
  startDriveTransfer,
} from '../driveTransfers';
import { fetchPrivateDriveSubject } from '../privateDrive';
import { sameDrive } from '../driveSubjects';
import {
  asError,
  core,
  DATABASE_HELD_ERROR_NAME,
  server,
  type Agent,
} from '@tomic/react';

/**
 * Cloud Vault without a button.
 *
 * Every account on a managed origin gets an encrypted backup of its personal
 * drive, free, whether it asked or not. Before this, backup was something a new
 * identity received during onboarding and everyone else had to find on the Sync
 * page — so an account that signed in with its secret on a second browser found
 * nothing, and was told its data lived "on another device". For someone on the
 * free tier there is no server and often no other device: the drive is
 * unhosted, and the browser profile that made it holds the only live copy. A
 * backup nobody has to think about is what makes that case answerable. It
 * counts as sync: the same drive comes back on a new device at sign-in.
 *
 * Three moments, one module:
 *
 * - {@link ensureVaultBackup}: enrol the drive (idempotent), fetch what other
 *   devices backed up, and back it up now. Called at sign-in and at boot, so
 *   existing accounts are covered too.
 * - {@link watchForVaultBackups}: back the drive up again a while after the
 *   last edit, and when the tab goes to the background. Coming back online,
 *   becoming visible and the periodic pass also pull first, which is what
 *   makes the vault a way to sync and not only a backup.
 * - {@link restoreFromVault}: pull the backup down on a device that has none of
 *   the data, without a click.
 *
 * All of it is best-effort. The vault needs a control-plane session, the wasm
 * bundle, and a device id; missing any of those makes every call here a quiet
 * no-op rather than an error the user has to read. A workspace with backup
 * switched off is a working workspace; onboarding and sign-in must never block
 * on this.
 */

export type VaultAutoBackupDeps = {
  /** Whether a control-plane session exists. Nothing here works without one. */
  hasAccount: () => Promise<boolean>;
  /**
   * Which account the session belongs to, so a pass can tell that another tab
   * signed in as someone else. `fresh` skips the session cache.
   */
  accountEmail?: (fresh?: boolean) => Promise<string | null>;
  canEnroll?: typeof canEnrollVault;
  /** Enrollment must wait until the local identity matches the portal account. */
  identityMatches?: (agentSubject: string) => Promise<boolean>;
  loadKeys: () => Promise<VaultKeyOps & { proofMessage: Uint8Array }>;
  /**
   * The local store the drive lives in, once it is attached — or null when
   * this build has none. Async because the ClientDb attaches a few hundred ms
   * after sign-in, and a restore or first backup asked for in that window
   * must wait for it rather than conclude there is nothing to write to.
   */
  db: (store: Store) => Promise<VaultCapableDb | null>;
  setUpVaultForDrive: typeof setUpVaultForDrive;
  runVaultBackup: typeof runVaultBackup;
  /**
   * Fetch what other devices backed up since this one last looked. Optional
   * so a host or a test without it simply backs up.
   */
  pullDrive?: typeof pullDrive;
  /**
   * Hold the drive's lock across the pull and the backup that follows, so the
   * backup can use the vault state the pull just read instead of asking
   * again. Optional: without it each takes the lock, and its own state.
   */
  withVaultLock?: typeof withVaultLock;
  listVaultDrives: typeof listVaultDrives;
  getVaultState: typeof getVaultState;
  recoverDriveKey: typeof recoverDriveKey;
  restoreDrive: typeof restoreDrive;
  /** Whether the app's own node holds the drive. Asked in the desktop app. */
  nodeHasDrive?: (store: Store, driveSubject: string) => Promise<boolean>;
  /** Fetch file bytes this device lacks; see {@link fetchMissingFiles}. */
  restoreFiles?: typeof restoreDriveFiles;
  /** Whether the user switched backup off for this drive on purpose. */
  optedOut: (driveSubject: string, agent?: string) => boolean;
  /**
   * Replace the store's copy of a drive the restore just wrote locally (see
   * `reopenRestoredDrive`). Optional so tests without a database can skip it.
   */
  reopenDrive?: (store: Store, driveSubject: string) => Promise<void>;
};

const OPT_OUT_KEY = 'atomic.vault.optOut';

// A disabled enrollment is also enforced by the service. This local choice
// controls uploads from this installation (including self-hosted web apps).
function vaultKey(drive: string, agent?: string): string {
  const subject = canonicalizeScheme(drive);

  return agent ? JSON.stringify([canonicalizeScheme(agent), subject]) : subject;
}

let sessionChoices: Set<string> | undefined;

function readOptOuts(): Set<string> {
  if (sessionChoices) return sessionChoices;

  try {
    const stored: string[] = JSON.parse(
      localStorage.getItem(OPT_OUT_KEY) ?? '[]',
    );

    // Keep older drive-wide opt-outs, including the previous DID spelling.
    return new Set(
      stored.map(key =>
        key.startsWith('in:')
          ? 'in:' + canonicalizeScheme(key.slice(3))
          : canonicalizeScheme(key),
      ),
    );
  } catch {
    return new Set();
  }
}

export function setVaultOptOut(
  driveSubject: string,
  optedOut: boolean,
  agent?: string,
): void {
  const drives = readOptOuts();
  const key = vaultKey(driveSubject, agent);

  drives[optedOut ? 'add' : 'delete'](key);
  drives[optedOut ? 'delete' : 'add'](`in:${key}`);

  try {
    localStorage.setItem(OPT_OUT_KEY, JSON.stringify([...drives]));
    sessionChoices = undefined;
  } catch {
    sessionChoices = drives;
  }

  // Re-enabling a deleted vault creates a new key.
  enrolled.delete(key);

  if (optedOut) {
    backedUp.delete(canonicalizeScheme(driveSubject));
    setVaultBackupProblem(driveSubject, undefined);
  }

  notifyVaultChanged(driveSubject);
}

export function isVaultOptedOut(driveSubject: string, agent?: string): boolean {
  const drives = readOptOuts();
  const key = vaultKey(driveSubject, agent);

  if (drives.has(key)) return true;
  if (drives.has(`in:${key}`)) return false;
  // An opt-in from v0.41.5 or v0.41.6 (`in:<drive>`) names no identity, so it
  // counts only once `resumeVaultBackup` finds the enrollment it made.
  if (drives.has(canonicalizeScheme(driveSubject))) return true;

  return !canHoldProviderCookie(getManagedApiBase()) && !isHostedDistribution();
}

/**
 * Confirms a choice to turn backup on that an older version stored without the
 * agent (`in:<drive>`): it is this account's if the account has an active
 * enrollment for the drive. Records it for this agent.
 *
 * Never lifts an opt-out. Until atomic-saas#378 is live, another device can
 * create an enrollment without a click, so an active one does not show that
 * the person turned backup on again.
 */
async function resumeVaultBackup(
  driveSubject: string,
  agent: string,
  deps: VaultAutoBackupDeps,
): Promise<boolean> {
  const drive = canonicalizeScheme(driveSubject);

  const olderOptIn = () => {
    const drives = readOptOuts();

    return (
      drives.has(`in:${drive}`) &&
      !drives.has(drive) &&
      !drives.has(vaultKey(drive, agent))
    );
  };

  if (
    !olderOptIn() ||
    !(await deps.hasAccount()) ||
    (deps.identityMatches && !(await deps.identityMatches(agent))) ||
    !(await deps.listVaultDrives()).some(
      ({ drive_subject, status }) =>
        status === 'active' && canonicalizeScheme(drive_subject) === drive,
    ) ||
    // Turned off while the service was answering.
    !olderOptIn()
  )
    return false;

  setVaultOptOut(driveSubject, false, agent);

  return true;
}

const defaultDeps: VaultAutoBackupDeps = {
  canEnroll: canEnrollVault,
  identityMatches: subject => accountMayBackUp(subject),
  hasAccount: async () => (await getManagedAccount()) !== null,
  accountEmail: async fresh =>
    (await getManagedAccount({ fresh }).catch(() => null))?.email ?? null,
  loadKeys: loadVaultKeyOps,
  // Same choice `useDriveVault` makes: the desktop and Android apps keep the
  // drive in their embedded node and have no ClientDb.
  db: async store => {
    if (isRunningInTauri()) return nodeVault;

    await store.waitForClientDb(CLIENT_DB_WAIT_MS);

    return pageDatabaseOf(store) ?? null;
  },
  setUpVaultForDrive,
  runVaultBackup,
  pullDrive,
  withVaultLock,
  listVaultDrives,
  getVaultState,
  recoverDriveKey,
  restoreDrive,
  restoreFiles: restoreDriveFiles,
  nodeHasDrive: embeddedNodeHasDrive,
  optedOut: isVaultOptedOut,
  reopenDrive: reopenRestoredDrive,
};

/**
 * Drives this session has enrolled, with their keys.
 *
 * In memory only, for the same reason `useVaultBackup` keeps its key in a ref:
 * the durable copy is the wrapped envelope on the control plane, and a page
 * that persisted the plaintext key would be persisting the one thing the vault
 * is designed never to hold. A reload recovers it by signing the proof message
 * again, which costs one round trip.
 */
const enrolled = new Map<
  string,
  { drivePseudonym: string; metadata?: string } & DriveKeyHandle
>();

/**
 * Drives this session saw land in Cloud Vault: a backup pass or a restore
 * finished. What the Getting started panel reads before it stops saying
 * "Only saved on this device". A later failed pass leaves the drive here,
 * since the copy the vault already holds is still there.
 */
const backedUp = new Set<string>();

/** Whether this session confirmed a Cloud Vault copy of `driveSubject`. */
export function isBackedUpInVault(driveSubject: string): boolean {
  return backedUp.has(canonicalizeScheme(driveSubject));
}

export function forgetEnrolledVaults(): void {
  ensuring.clear();
  enrolled.clear();
  backedUp.clear();
  fileSearches.clear();
}

const FILE_SEARCH_RETRY_MS = 10 * 60_000;

/** Per drive, when to look for missing files again. */
const fileSearches = new Map<string, { running: boolean; at: number }>();

/**
 * A pull brings File resources, not their bytes. The desktop app fetches
 * those here: once per session, and after a pull that brought changes. Any app
 * also goes on here with the files of a restore that was cut short because its
 * tab closed or the network went ({@link followRestoredFiles}). While
 * a file is missing it looks again later: a device uploads a file after the
 * history that names it.
 *
 * Nobody waits for it, and it runs outside the drive's lock: files can take
 * long to arrive, and backups go on meanwhile.
 */
function fetchMissingFiles(
  key: string,
  driveSubject: string,
  broughtChanges: boolean,
  restoreFiles: () => ReturnType<typeof restoreDriveFiles>,
): void {
  const search = fileSearches.get(key) ?? { running: false, at: 0 };
  fileSearches.set(key, search);

  if (broughtChanges) search.at = 0;
  if (search.running || Date.now() < search.at) return;

  search.running = true;
  // A pull that brings changes meanwhile resets this.
  search.at = Infinity;

  void restoreFiles()
    .then(
      // One that cannot be read stays that way; do not download it again.
      found => !found?.missing,
      error => {
        console.warn('[cloud-vault] fetching files failed', error);

        return false;
      },
    )
    .then(complete => {
      search.running = false;

      if (!complete && search.at === Infinity)
        search.at = Date.now() + FILE_SEARCH_RETRY_MS;
      notifyVaultChanged(driveSubject);
    });
}

/**
 * Whether files of this drive are coming in by themselves in this tab. A screen
 * does not call them missing meanwhile; {@link onVaultChanged} tells it when
 * that is over.
 */
export function isFetchingVaultFiles(
  driveSubject: string,
  agentSubject?: string,
): boolean {
  const key = vaultKey(driveSubject, agentSubject);

  return fetchingFiles.has(key) || !!fileSearches.get(key)?.running;
}

export type EnsureVaultOutcome =
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; error: Error }
  /**
   * The pass sealed an object the vault cannot store, so nothing went up and
   * no retry will change that. `error` carries the sizes.
   */
  | { status: 'too-large'; error: VaultObjectTooLargeError }
  | BackupOutcome;

/**
 * Enrol `driveSubject` in Cloud Vault if it is not yet, and back it up now.
 *
 * Idempotent: the control plane returns the existing enrollment for a drive
 * this account already has, and `setUpVaultForDrive` adopts the stored key
 * rather than minting a second one. So this is safe to call on every sign-in,
 * which is the point — an account that never went through onboarding here gets
 * its backup the next time it signs in.
 *
 * Backs up straight away rather than only enrolling, for the reason
 * onboarding does: an enrollment with nothing in it reports a protection the
 * account does not have.
 */
export function ensureVaultBackup(
  store: Store,
  driveSubject: string,
  deps: VaultAutoBackupDeps = defaultDeps,
  /**
   * `pull: false` skips fetching other devices' changes first. For the pass
   * that follows an edit: the edit has to go up, and the next periodic pass
   * pulls anyway.
   */
  options: { pull?: boolean } = {},
): Promise<EnsureVaultOutcome> {
  // Sign-in and the boot watcher both ask for the same drive within the same
  // second. `runVaultBackup` already shares an in-flight pass, but enrolling
  // and unwrapping the key twice is still two round trips for nothing.
  const key = vaultKey(driveSubject, store.getAgent()?.subject);
  const existing = ensuring.get(key);

  if (existing) return existing;

  const pass = ensureVaultBackupOnce(
    store,
    driveSubject,
    deps,
    options.pull ?? true,
  )
    .then(outcome => {
      // Skips are by design, but the reason is exactly what someone looking
      // at a Sync page that still says "off" needs to see.
      if (outcome.status === 'skipped') {
        console.info('[cloud-vault] backup skipped:', outcome.reason);
      }

      return outcome;
    })
    .finally(() => {
      if (ensuring.get(key) === pass) ensuring.delete(key);
    });
  ensuring.set(key, pass);

  return pass;
}

const ensuring = new Map<string, Promise<EnsureVaultOutcome>>();

/**
 * How long to wait for the ClientDb to attach after sign-in. Deriving the
 * database name and unwrapping the agent's key takes a few hundred ms on a
 * laptop; a phone with a slow key unwrap wants a generous ceiling.
 */
const CLIENT_DB_WAIT_MS = 20_000;

type VaultChangeListener = (driveSubject: string) => void;
const vaultChangeListeners = new Set<VaultChangeListener>();

/**
 * Called when a drive's enrollment or backup changed through the automatic
 * path, so a screen that shows the vault's status (the Sync page) re-reads it
 * rather than keeping the "off" it rendered a moment earlier.
 */
export function onVaultChanged(listener: VaultChangeListener): () => void {
  vaultChangeListeners.add(listener);

  return () => {
    vaultChangeListeners.delete(listener);
  };
}

function notifyVaultChanged(driveSubject: string): void {
  for (const listener of vaultChangeListeners) listener(driveSubject);
}

/** Tell those screens that a pass went through, automatic or by hand. */
export function noteVaultBackup(
  driveSubject: string,
  outcome: BackupOutcome,
): void {
  if (outcome.status === 'backed-up')
    backedUp.add(canonicalizeScheme(driveSubject));

  notifyVaultChanged(driveSubject);
}

/**
 * Whether the account this pass started for is no longer the one signed in.
 * Another tab can sign in as a different account mid-pass; the shared cookie
 * then belongs to that account, and the control plane rightly answers that it
 * has no such enrollment. That is the account changing, not a failed backup.
 */
async function accountChangedSince(
  store: Store,
  agentSubject: string,
  deps: VaultAutoBackupDeps,
  accountEmail: string | null,
): Promise<boolean> {
  if (store.getAgent()?.subject !== agentSubject) return true;

  try {
    if (!(await deps.hasAccount())) return true;

    // The identity check alone cannot see this: an account that is still
    // onboarding has no recovery secret or enrollment to disagree with.
    if (
      accountEmail &&
      deps.accountEmail &&
      (await deps.accountEmail(true)) !== accountEmail
    ) {
      return true;
    }

    return (
      !!deps.identityMatches && !(await deps.identityMatches(agentSubject))
    );
  } catch {
    return false;
  }
}

async function ensureVaultBackupOnce(
  store: Store,
  driveSubject: string,
  deps: VaultAutoBackupDeps,
  pull: boolean,
): Promise<EnsureVaultOutcome> {
  const agent = store.getAgent();

  if (!agent?.subject) return { status: 'skipped', reason: 'not signed in' };

  // Not after every edit: the periodic pass is soon enough to ask the service.
  if (
    deps.optedOut(driveSubject, agent.subject) &&
    !(
      pull &&
      (await resumeVaultBackup(driveSubject, agent.subject, deps).catch(
        () => false,
      ))
    )
  ) {
    return { status: 'skipped', reason: 'backup switched off for this drive' };
  }

  let accountEmail: string | null = null;
  const controller = new AbortController();
  const { signal } = controller;
  const stop = () => controller.abort();
  const offAgent = store.on(StoreEvents.AgentChanged, next => {
    if (next?.subject !== agent.subject) stop();
  });
  const offLogout = onManagedLogout(stop);
  if (typeof window !== 'undefined') window.addEventListener('pagehide', stop);

  try {
    // Cached keys do not imply that the account session is still valid.
    if (!(await deps.hasAccount())) {
      return { status: 'skipped', reason: 'no account session' };
    }

    if (deps.accountEmail) accountEmail = await deps.accountEmail();
    signal.throwIfAborted();
    const db = await deps.db(store);
    signal.throwIfAborted();

    if (!db) return { status: 'skipped', reason: 'no local database' };

    // A drive on a server can have a vault too. Its data is not in this app's
    // node, and a pull would copy all of it to this computer.
    if (
      isRunningInTauri() &&
      deps.nodeHasDrive &&
      !(await deps.nodeHasDrive(store, driveSubject))
    ) {
      return { status: 'skipped', reason: 'this device does not hold it' };
    }

    signal.throwIfAborted();

    const cacheKey = vaultKey(driveSubject, agent.subject);
    let known = enrolled.get(cacheKey);

    // Display metadata is shared with SaaS; read it from the local drive.
    const metadata = await driveDisplayMetadata(store, driveSubject);
    const metadataKey = JSON.stringify(metadata);

    if (!known || (known.metadata ?? '{}') !== metadataKey) {
      if (
        deps.identityMatches &&
        !(await deps.identityMatches(agent.subject))
      ) {
        return {
          status: 'skipped',
          reason: 'account identity needs reconciliation',
        };
      }

      signal.throwIfAborted();

      if (deps.canEnroll && !(await deps.canEnroll(driveSubject, signal))) {
        return {
          status: 'skipped',
          reason: 'automatic backup is not allowed for this drive',
        };
      }

      const keys = await deps.loadKeys();
      const proof = await agentVaultProof(agent, keys.proofMessage);

      if (store.getAgent()?.subject !== agent.subject) {
        return {
          status: 'skipped',
          reason: 'identity changed during backup setup',
        };
      }

      signal.throwIfAborted();
      const { enrollment, driveKey, keyEpoch } = await deps.setUpVaultForDrive({
        signal,
        keys,
        driveSubject,
        metadata,
        agentSubject: agent.subject,
        // The agent signs a fixed message; its key is never read. That is what
        // keeps non-extractable and hardware-backed keys usable here.
        agentSecret: proof,
      });
      known = {
        drivePseudonym: enrollment.drive_pseudonym,
        driveKey,
        keyEpoch,
        metadata: metadataKey,
      };
      enrolled.set(cacheKey, known);
      if (typeof enrollment.last_backup_at === 'number')
        backedUp.add(canonicalizeScheme(driveSubject));
    }

    if (store.getAgent()?.subject !== agent.subject) {
      return {
        status: 'skipped',
        reason: 'identity changed during backup setup',
      };
    }

    signal.throwIfAborted();
    let held = known;
    let broughtChanges = false;
    const agentSubject = agent.subject;

    // Still the account and identity this pass started for, or stop.
    const assertSameAccount = async () => {
      signal.throwIfAborted();

      if (
        store.getAgent()?.subject !== agentSubject ||
        !(await deps.hasAccount()) ||
        (accountEmail &&
          deps.accountEmail &&
          (await deps.accountEmail()) !== accountEmail) ||
        (deps.identityMatches && !(await deps.identityMatches(agentSubject)))
      ) {
        controller.abort();
      }

      signal.throwIfAborted();
    };

    // The drive was re-keyed since this key was cached: fetch the current
    // envelope, and remember it so the next tick does not refetch.
    const refreshDriveKey = async () => {
      const keys = await deps.loadKeys();
      const fresh = await deps.recoverDriveKey({
        keys,
        drivePseudonym: held.drivePseudonym,
        agentSecret: await agentVaultProof(agent, keys.proofMessage),
      });
      held = { drivePseudonym: held.drivePseudonym, ...fresh };
      enrolled.set(cacheKey, held);

      return fresh;
    };

    const backUp = (lock?: VaultLockHold, state?: VaultDriveState) =>
      deps.runVaultBackup({
        signal,
        db,
        driveSubject,
        drivePseudonym: held.drivePseudonym,
        driveKey: held.driveKey,
        driveKeyEpoch: held.keyEpoch,
        beforeNetworkWrite: assertSameAccount,
        beforeExport: pass => fetchPinnedReleases(store, driveSubject, pass),
        refreshDriveKey,
        ...(lock ? { lock, state } : {}),
      });

    // Other devices first. What they backed up is merged in before this
    // device exports, so its pass ships only what it wrote itself and a
    // checkpoint it publishes covers what it now holds.
    const pullThenBackUp = async (lock?: VaultLockHold) => {
      let state: VaultDriveState | undefined;

      try {
        const pulled = await deps.pullDrive!({
          signal,
          lock,
          db,
          driveSubject,
          drivePseudonym: held.drivePseudonym,
          driveKey: held.driveKey,
          driveKeyEpoch: held.keyEpoch,
          refreshDriveKey,
          beforeImport: assertSameAccount,
        });

        signal.throwIfAborted();

        // The import wrote the local database directly. The copies this tab
        // has open are older; merge them now, so the tab shows what came in
        // and its next save builds on it. (The database itself merges a
        // snapshot that is behind it, so nothing is lost if a tab misses this.)
        broughtChanges = pulled.changedSubjects.length > 0;
        await mergeImportedIntoStore(store, pulled);

        if (pulled.status === 'partial') {
          console.warn(
            '[cloud-vault] other devices backed up changes this device could not fully apply yet',
          );
        }

        ({ state } = pulled);
      } catch (error) {
        if (
          signal.aborted ||
          error instanceof VaultSessionEndedError ||
          // The vault is not answering. The backup would wait on it just as
          // long, holding the drive's lock; the pass failed, and is retried.
          error instanceof VaultTimeoutError ||
          // Another tab signed in as a different account while this pull
          // ran, so the control plane no longer knows this enrollment. The
          // outer handler skips the pass quietly, as it does for a backup.
          (await accountChangedSince(store, agentSubject, deps, accountEmail))
        ) {
          throw error;
        }

        // A pull that failed is not a reason to leave this device's own
        // edits out of the vault. It is tried again on the next pass.
        console.warn('[cloud-vault] pull failed', error);
      }

      signal.throwIfAborted();

      try {
        return await backUp(lock, state);
      } finally {
        // Also when the backup failed: a vault that is full still has files
        // for this device.
        const cutShort = readPendingFiles().has(cacheKey);

        if (
          deps.restoreFiles &&
          (isRunningInTauri() || cutShort) &&
          !fetchingFiles.has(cacheKey) &&
          !signal.aborted
        ) {
          const { restoreFiles } = deps;
          const { drivePseudonym, driveKey, keyEpoch } = held;
          fetchMissingFiles(cacheKey, driveSubject, broughtChanges, () => {
            const files = restoreFiles({
              db,
              driveSubject,
              drivePseudonym,
              driveKey,
              keyEpoch,
              beforeImport: assertSameAccount,
            });
            if (cutShort)
              followRestoredFiles(driveSubject, agentSubject, files);

            return files;
          });
        }
      }
    };

    const outcome = await (!pull || !deps.pullDrive
      ? backUp()
      : deps.withVaultLock
        ? deps.withVaultLock(held.drivePseudonym, signal, pullThenBackUp)
        : pullThenBackUp());
    signal.throwIfAborted();
    noteVaultBackup(driveSubject, outcome);
    clearVaultFull(store, driveSubject);

    return outcome;
  } catch (error) {
    // A stale key or enrollment must not be reused after a failure; the next
    // attempt re-derives both from the control plane.
    enrolled.delete(vaultKey(driveSubject, agent.subject));

    if (
      signal.aborted ||
      error instanceof VaultSessionEndedError ||
      (await accountChangedSince(store, agent.subject, deps, accountEmail))
    ) {
      return {
        status: 'skipped',
        reason: 'backup cancelled by account change',
      };
    }

    console.warn('[cloud-vault] backup failed', error);

    // Neither is something a retry fixes; say so once per drive until a
    // backup succeeds again, instead of failing quietly every minute.
    if (error instanceof VaultObjectTooLargeError) {
      // `runVaultBackup` recorded it for the screens that show this drive's
      // backup; they re-read on this.
      notifyVaultChanged(driveSubject);
      announceVaultFull(store, driveSubject, 'too-large');

      return { status: 'too-large', error };
    }

    // The screens that show this drive's backup re-read on this too: what they
    // show may date from before it was enrolled, or the service answered.
    setVaultBackupProblem(driveSubject, { kind: 'failed' });
    notifyVaultChanged(driveSubject);

    if (/quota exceeded/i.test(String((error as Error)?.message))) {
      announceVaultFull(store, driveSubject);
    }

    return {
      status: 'failed',
      error: asError(error),
    };
  } finally {
    offAgent();
    offLogout();
    if (typeof window !== 'undefined')
      window.removeEventListener('pagehide', stop);
  }
}

/**
 * Why a drive is not being backed up although Cloud Vault is on: the vault is
 * `full`, or what the pass sealed is `too-large` to store as one object.
 */
export type VaultBlockedReason = 'full' | 'too-large';

type VaultFullListener = (
  driveSubject: string,
  reason: VaultBlockedReason,
) => void;

const vaultFullListeners = new Set<VaultFullListener>();
const vaultFullAnnounced = new WeakMap<Store, Set<string>>();

/**
 * Hear about drives that are not being backed up because their Cloud Vault is
 * full, or because the backup is too large to store. Neither is a bug, so it
 * does not go through the error handler; the listener (CloudVaultWatcher) shows
 * a notice instead. Returns the unsubscribe function.
 */
export function onVaultFull(listener: VaultFullListener): () => void {
  vaultFullListeners.add(listener);

  return () => {
    vaultFullListeners.delete(listener);
  };
}

/** Says so once per drive until a backup succeeds again. */
export function announceVaultFull(
  store: Store,
  driveSubject: string,
  reason: VaultBlockedReason = 'full',
): void {
  // Nobody is listening yet (app still booting): stay unannounced so the next
  // retry can still deliver it.
  if (vaultFullListeners.size === 0) return;

  let drives = vaultFullAnnounced.get(store);

  if (!drives) {
    drives = new Set();
    vaultFullAnnounced.set(store, drives);
  }

  if (drives.has(driveSubject)) return;

  drives.add(driveSubject);
  for (const listener of [...vaultFullListeners])
    listener(driveSubject, reason);
}

function clearVaultFull(store: Store, driveSubject: string): void {
  vaultFullAnnounced.get(store)?.delete(driveSubject);
}

/** Incremental packs make short idle backups cheap; unchanged drives upload nothing. */
export const AUTO_BACKUP_IDLE_MS = 5_000;
export const AUTO_BACKUP_MAX_WAIT_MS = 30_000;
export const AUTO_BACKUP_RETRY_MS = 60_000;
/**
 * A tab that becomes visible looks for other devices' changes, but not more
 * often than this: switching tabs back and forth is not a reason to ask the
 * vault each time. Coming back online and the periodic pass always look.
 */
export const VISIBLE_PULL_MIN_MS = 60_000;

export type VaultRestoreOutcome =
  | { status: 'restored'; outcome: RestoreOutcome }
  | { status: 'partial'; error: Error }
  | { status: 'no-backup'; reason: string; otherBackupAvailable?: boolean }
  | { status: 'failed'; error: Error };

const PENDING_FILES_KEY = 'atomic.vault.pendingFiles';

/** Restores of this tab that are still fetching files. */
const fetchingFiles = new Set<string>();

function readPendingFiles(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(PENDING_FILES_KEY) ?? '[]'));
  } catch {
    return new Set();
  }
}

function setFilesPending(key: string, pending: boolean): void {
  try {
    const keys = readPendingFiles();
    if (pending) keys.add(key);
    else keys.delete(key);
    localStorage.setItem(PENDING_FILES_KEY, JSON.stringify([...keys]));
  } catch {
    // Storage unavailable: a restore cut short is not picked up again.
  }
}

/**
 * Look after the files of a drive that opened before they were here
 * (`outcome.files`). Remembers on this device that they are on their way, so
 * the next backup pass that pulls goes on with them when the tab closed or the
 * network went, and says at the end when some could not be restored.
 *
 * A backup made meanwhile is safe: a file this device lacks is only counted as
 * missing there, and nothing ever tells the vault to drop one.
 */
export function followRestoredFiles(
  driveSubject: string,
  agentSubject: string | undefined,
  files: Promise<BlobRestoreOutcome | undefined> | undefined,
): void {
  const key = vaultKey(driveSubject, agentSubject);
  // Two callers of one restore wait for the same files.
  if (!files || fetchingFiles.has(key)) return;

  setFilesPending(key, true);
  fetchingFiles.add(key);

  void files
    .then(
      blobs => {
        setFilesPending(key, false);
        if (blobs?.missing || blobs?.unreadable)
          reportIncompleteRestore('files');
      },
      error => {
        if (!(error instanceof VaultSessionEndedError))
          console.warn('[cloud-vault] restoring files was cut short', error);
      },
    )
    .finally(() => {
      fetchingFiles.delete(key);
      notifyVaultChanged(driveSubject);
    });
}

/**
 * Bring `driveSubject` back from its vault, if there is one to bring.
 *
 * `no-backup` covers every case where restoring is not possible rather than
 * broken — no session, no enrollment, an enrollment with nothing confirmed in
 * it — so a caller can fall through to its other routes without showing an
 * error for a device that simply has nothing to restore.
 *
 * Resolves once the documents are in. The files follow in the background, see
 * {@link followRestoredFiles}. Calling it again while it runs joins the running
 * restore, see `restoreDrive`.
 */
export async function restoreFromVault(
  store: Store,
  driveSubject: string,
  deps: VaultAutoBackupDeps = defaultDeps,
  /**
   * How much of the backup is downloaded, 0 to 1. Called again with the same
   * number when the documents go in, so a caller can tell slow from stuck.
   */
  onProgress?: (fraction: number) => void,
): Promise<VaultRestoreOutcome> {
  const agent = store.getAgent();
  const agentSubject = agent?.subject;

  if (!agent || !agentSubject)
    return { status: 'no-backup', reason: 'not signed in' };

  // Taken before the first request, so its pagehide listener is registered
  // while this document is still the live one. The catch reads it.
  const pageSignal = pageRequestSignal();
  let finishTransfer: ((ok: boolean) => void) | undefined;
  let arrived = false;
  let files: RestoreOutcome['files'];
  let sessionEnded = false;
  // The account this restore runs for, once known. `undefined` until then.
  let account: string | null | undefined;
  let sessionCheck: Promise<void> = Promise.resolve();
  const unsubscribe = onManagedSessionChanged(() => {
    // First sign-in also announces a session change, for the very account
    // this restore runs for. Only a different account ends the restore.
    if (account === undefined) return;

    if (!deps.accountEmail) {
      sessionEnded = true;

      return;
    }

    const readAccount = deps.accountEmail;
    sessionCheck = sessionCheck.then(async () => {
      const current = await readAccount(true).catch(() => null);

      if (current !== account) sessionEnded = true;
    });
  });
  const unsubscribeLogout = onManagedLogout(() => {
    sessionEnded = true;
  });

  const assertCurrentSession = async () => {
    await sessionCheck;

    if (sessionEnded || pageSignal?.aborted || store.getAgent() !== agent) {
      throw new VaultSessionEndedError();
    }
  };

  const absentFromNode = isNotFound(
    store.resources.get(store.normalizeSubject(driveSubject))?.error,
  );

  try {
    // Session first: one quick request, against a database wait of up to
    // `CLIENT_DB_WAIT_MS`. Sign-in calls this on every device that holds no
    // data, and a browser that never signed in to the account — the common
    // case for a fresh one — should not sit on "Restoring…" for twenty seconds
    // to be told there was nothing to ask.
    if (!(await deps.hasAccount())) {
      return { status: 'no-backup', reason: 'no account session' };
    }

    account = deps.accountEmail ? await deps.accountEmail() : null;

    const readable = (await deps.listVaultDrives()).filter(
      canRestoreVaultEnrollment,
    );
    const enrollment = findVaultEnrollment(readable, driveSubject);
    const otherBackupAvailable = readable.some(
      e =>
        e !== enrollment &&
        e.last_backup_at !== null &&
        (!e.agent_subject ||
          canonicalizeScheme(e.agent_subject) ===
            canonicalizeScheme(agentSubject)),
    );

    if (!enrollment) {
      return {
        status: 'no-backup',
        reason: 'drive is not backed up',
        otherBackupAvailable,
      };
    }

    const state = await deps.getVaultState(enrollment.drive_pseudonym);

    // An empty vault restores zero resources, which on screen is
    // indistinguishable from a failed restore.
    if (state.confirmed_objects === 0) {
      return {
        status: 'no-backup',
        reason: 'the vault is empty',
        otherBackupAvailable,
      };
    }

    finishTransfer = startDriveTransfer(
      agentSubject,
      driveSubject,
      enrollment.drive_name,
    );
    const db = await deps.db(store);

    if (!db)
      throw new Error('No local database is available for Cloud Vault restore');

    const keys = await deps.loadKeys();
    const { driveKey, keyEpoch } = await deps.recoverDriveKey({
      keys,
      drivePseudonym: enrollment.drive_pseudonym,
      agentSecret: await agentVaultProof(agent, keys.proofMessage),
    });
    await assertCurrentSession();
    let downloaded = 0;
    const outcome = await deps.restoreDrive({
      db,
      driveSubject,
      drivePseudonym: enrollment.drive_pseudonym,
      driveKey,
      keyEpoch,
      onProgress: (done, total) => {
        downloaded = total === 0 ? 1 : done / total;
        noteDriveTransferProgress(agentSubject, driveSubject, downloaded);
        onProgress?.(downloaded);
      },
      beforeImport: () => {
        // The files use this check too, after the documents are in.
        if (!files) onProgress?.(downloaded);

        return assertCurrentSession();
      },
      filesInBackground: true,
    });
    files = outcome.files;
    await assertCurrentSession();

    if (outcome.resourcesRestored === 0) {
      throw new Error('The Cloud Vault backup restored no resources');
    }

    // Restoring a vault copy does not upload it to the node. Keep a drive no
    // Cloud Server hosts on this device, so saves and subscriptions stay here.
    // A transport failure alone says nothing about where the drive is hosted.
    await keepUnhostedRestoreLocal(store, driveSubject, absentFromNode);

    // Reopen against the database after import so the previous missing lookup
    // does not remain cached in the store.
    await deps.reopenDrive?.(store, driveSubject);

    // The same for everything else the import wrote and this tab already
    // holds, as after a pull.
    await mergeImportedIntoStore(store, outcome);

    await assertCurrentSession();
    followRestoredFiles(driveSubject, agentSubject, files);
    arrived = true;

    if (outcome.objectsUnreadable) {
      return {
        status: 'partial',
        error: new Error(incompleteRestoreMessage('history')),
      };
    }

    // The device now holds the drive and the key; later edits here should go
    // back up without a second enrollment round trip.
    enrolled.set(vaultKey(driveSubject, agentSubject), {
      drivePseudonym: enrollment.drive_pseudonym,
      driveKey,
      keyEpoch,
    });
    backedUp.add(canonicalizeScheme(driveSubject));
    notifyVaultChanged(driveSubject);

    return { status: 'restored', outcome };
  } catch (error) {
    // A discarded document cancels its own in-flight requests, and they land
    // here as `TypeError: Failed to fetch`, indistinguishable by type from a
    // control plane that is really unreachable. The page is already gone, so
    // there is nobody to warn and the warning reads as a defect on every
    // navigation that happens to interrupt a restore. `Client
    // .fetchResourceHTTP` draws the same line for reads, and the backup path
    // above for its own cancellation.
    if (!pageSignal?.aborted && !(error instanceof VaultSessionEndedError)) {
      console.warn('[cloud-vault] restore failed', error);

      // Known to have a backup: it was started, or planned with others.
      if (finishTransfer || hasDriveTransfer(agentSubject, driveSubject)) {
        failDriveTransfer(agentSubject, {
          drive: driveSubject,
          error: asError(error),
          retry: () => retryRestore(store, driveSubject, deps),
        });
        if (isDatabaseBlocked() || isDatabaseHeld(error))
          retryOnceUnblocked(store, driveSubject, deps);
      }
    }

    return {
      status: 'failed',
      error: asError(error),
    };
  } finally {
    finishTransfer?.(arrived);

    // The files are fetched under the same session check.
    void Promise.resolve(files)
      .catch(() => undefined)
      .then(() => {
        unsubscribe();
        unsubscribeLogout();
      });
  }
}

const isDatabaseHeld = (error: unknown) =>
  error instanceof Error && error.name === DATABASE_HELD_ERROR_NAME;

/** Another tab kept the database: nobody has to ask again once it is free. */
function retryOnceUnblocked(
  store: Store,
  driveSubject: string,
  deps: VaultAutoBackupDeps,
): void {
  const agent = store.getAgent();
  let done = false;

  const settle = async () => {
    let held = false;
    const local = await store.getLocalResource(driveSubject).catch(error => {
      held = isDatabaseHeld(error);

      return undefined;
    });
    // Still held: the state changes once it is free.
    if (done || held || isDatabaseBlocked()) return;
    done = true;
    stop();
    if (store.getAgent() !== agent) return;

    // It was here all along, only out of reach.
    if (local) clearDriveTransferFailure(agent?.subject, driveSubject);
    else await retryRestore(store, driveSubject, deps);
  };

  const stop = onDatabaseBlockedChanged(() => {
    if (!isDatabaseBlocked()) void settle();
  });

  // The call fails before the database counts as blocked, and it never does
  // when taking it over from the other tab works. Then this read succeeds.
  if (!isDatabaseBlocked()) void settle();
}

/** "Try again" for a restore that failed, with what would have come after it. */
async function retryRestore(
  store: Store,
  driveSubject: string,
  deps: VaultAutoBackupDeps,
): Promise<void> {
  const agent = store.getAgent();
  const outcome = await restoreFromVault(store, driveSubject, deps);
  if (store.getAgent() !== agent) return;

  if (outcome.status === 'no-backup') {
    // Without a session nobody can tell, so it stays.
    if (await deps.hasAccount())
      clearDriveTransferFailure(agent?.subject, driveSubject);
  } else if (
    outcome.status !== 'failed' &&
    sameDrive(driveSubject, await store.privateDriveSubject())
  ) {
    await restoreListedDrives(store, driveSubject, deps);
  }
}

/**
 * The drives that are this identity's to back up: its personal drive, and the
 * unhosted drives listed there that it made itself (a guest's Welcome
 * drive). Cloud Vault belongs to the person, so a drive someone else made is
 * never enrolled here, even when this device holds it; a drive on a server
 * already has a home.
 */
async function ownDrives(store: Store, agent: Agent): Promise<string[]> {
  const home = await fetchPrivateDriveSubject(store, agent).catch(
    () => undefined,
  );

  if (!home) return [];

  const drives = [home];

  try {
    const listed = (await store.getResource(home)).get(
      server.properties.drives,
    );

    for (const drive of Array.isArray(listed) ? listed : []) {
      if (
        typeof drive !== 'string' ||
        drive === home ||
        !store.isUnhostedDrive(drive)
      )
        continue;

      const writers = (await store.getResource(drive)).get(
        core.properties.write,
      );

      if (Array.isArray(writers) && writers[0] === agent.subject)
        drives.push(drive);
    }
  } catch {
    // An unreadable list still leaves the personal drive.
  }

  return drives;
}

/**
 * Turn on the free Cloud Vault backup of every drive this identity made that
 * has no other home, and back each up now (see {@link ensureVaultBackup}).
 * Run at boot and right after an account adopts the identity: registering
 * from "Save your work" is what makes a guest's work reach another browser.
 * Drives this device holds no data for are left to sign-in, which restores
 * them. Never throws; skips and failures are the outcomes.
 */
export async function backUpOwnDrives(
  store: Store,
  agent: Agent,
  deps: VaultAutoBackupDeps = defaultDeps,
): Promise<EnsureVaultOutcome[]> {
  const outcomes: EnsureVaultOutcome[] = [];

  for (const drive of await ownDrives(store, agent)) {
    if (store.getAgent()?.subject !== agent.subject) break;
    if (!(await deviceHasDriveData(store, drive))) continue;

    outcomes.push(await ensureVaultBackup(store, drive, deps));
  }

  return outcomes;
}

/**
 * After the personal drive came back from Cloud Vault, bring back the other
 * drives it lists that this account backs up too (a registered guest's
 * Welcome drive). Without this they are listed but not here: opening one asks
 * a server that never had it. Drives this device already keeps are left
 * alone, and nothing here asks a server for a drive. Never throws.
 */
export async function restoreListedDrives(
  store: Store,
  home: string,
  deps: VaultAutoBackupDeps = defaultDeps,
): Promise<VaultRestoreOutcome[]> {
  const outcomes: VaultRestoreOutcome[] = [];
  const agent = store.getAgent();
  let endPlan: ((drive?: string) => void) | undefined;

  try {
    const listed = (await store.getResource(home)).get(
      server.properties.drives,
    );
    const drives = (Array.isArray(listed) ? listed : []).filter(
      (drive): drive is string =>
        typeof drive === 'string' &&
        canonicalizeScheme(drive) !== canonicalizeScheme(home),
    );

    if (!drives.length || !(await deps.hasAccount())) return outcomes;

    const readable = (await deps.listVaultDrives()).filter(
      canRestoreVaultEnrollment,
    );
    const missing: { drive: string; name?: string | null }[] = [];

    for (const drive of drives) {
      const enrollment = findVaultEnrollment(readable, drive);
      if (!enrollment) continue;

      // The unhosted registry controls routing and can outlive browser data.
      // Only a resource we can actually read locally makes recovery redundant.
      const local = await store.getLocalResource(drive).catch(() => undefined);
      if (store.getAgent() !== agent) return outcomes;
      if (!local) missing.push({ drive, name: enrollment.drive_name });
    }

    clearDriveTransferFailure(agent?.subject);
    // The sync status counts them from here on.
    endPlan = planDriveTransfers(agent?.subject, missing);

    for (const { drive } of missing) {
      if (store.getAgent() !== agent) break;
      const outcome = await restoreFromVault(store, drive, deps);
      if (outcome.status === 'no-backup') endPlan(drive);
      outcomes.push(outcome);
    }
  } catch (error) {
    console.warn('[cloud-vault] restoring the listed drives failed', error);

    if (
      store.getAgent() === agent &&
      !(error instanceof VaultSessionEndedError)
    )
      failDriveTransfer(agent?.subject, {
        error: asError(error),
        retry: () => restoreListedDrives(store, home, deps),
      });
  } finally {
    endPlan?.();
  }

  return outcomes;
}

/** Local Tauri data lives in its embedded node, not the browser's unhosted registry. */
export function isEmbeddedVaultDrive(
  store: Store,
  drive = store.getDrive(),
): boolean {
  if (!isRunningInTauri()) return false;
  const active = store.getDrive();
  const url =
    (drive && store.getKnownDriveServer(drive)) ||
    (!drive ||
    (active && canonicalizeScheme(active) === canonicalizeScheme(drive))
      ? store.getServerUrl()
      : undefined);

  return !!url && new URL(url).origin === getLocalServerOrigin();
}

/**
 * Incremental backups while the app is running. Keep every edited drive queued,
 * cap the debounce, and retry after account/network recovery without another edit.
 * Remote drives are only backed up when already enrolled with this account.
 */
export function watchForVaultBackups(
  store: Store,
  deps: VaultAutoBackupDeps = defaultDeps,
  options: {
    idleMs?: number;
    maxWaitMs?: number;
    retryMs?: number;
    /** See {@link VISIBLE_PULL_MIN_MS}. */
    visiblePullMs?: number;
    window?: Window | null;
  } = {},
): () => void {
  const idleMs = options.idleMs ?? AUTO_BACKUP_IDLE_MS;
  const maxWaitMs = options.maxWaitMs ?? AUTO_BACKUP_MAX_WAIT_MS;
  const win =
    options.window === undefined
      ? typeof window === 'undefined'
        ? null
        : window
      : options.window;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let generation = 0;
  // A drive switch can replace the active node before the timer fires.
  const pending = new Map<string, { drive: string; embedded: boolean }>();
  // Whether the next pass also fetches other devices' changes. Set at mount
  // and by `resume` (online, visible, the periodic pass), not by an edit.
  let pullNext = true;
  // When a pass that pulls last started; see `onVisibility`.
  let lastPullAt: number | undefined;
  const visiblePullMs = options.visiblePullMs ?? VISIBLE_PULL_MIN_MS;

  const flush = () => {
    clearTimeout(timer);
    clearTimeout(deadline);
    timer = deadline = undefined;
    const drives = [...pending.values()];
    pending.clear();
    const pull = pullNext;
    const identity = store.getAgent()?.subject;
    const passGeneration = generation;

    if (!identity) return;

    if (drives.length) {
      pullNext = false;
      if (pull) lastPullAt = Date.now();
    }

    void (async () => {
      // Avoid enrollment discovery requests when signed out. Failures keep
      // work queued so a reconnect or periodic retry can finish it later.
      const retry = (item: (typeof drives)[number]) => {
        if (
          !stopped &&
          passGeneration === generation &&
          store.getAgent()?.subject === identity
        ) {
          const key = canonicalizeScheme(item.drive);
          if (!pending.has(key)) pending.set(key, item);
          // The pull did not happen either.
          pullNext ||= pull;
        }
      };

      try {
        if (!drives.length || stopped) {
          drives.forEach(retry);

          return;
        }

        // Signed out: drop the queue instead of asking again on every flush.
        // A sign-in in this tab resets the scheduler; one in another tab is
        // found by the next edit, focus or periodic pass.
        if (!(await deps.hasAccount())) return;

        const remote = drives.filter(
          ({ drive, embedded }) =>
            !store.isUnhostedDrive(drive) &&
            !enrolled.has(vaultKey(drive, identity)) &&
            !embedded,
        );
        // Discovery is only needed for drives whose enrollment is unknown.
        // Keep those queued on failure and let independent backups proceed.
        const existing = remote.length
          ? await deps.listVaultDrives().catch(() => {
              remote.forEach(retry);

              return [];
            })
          : [];

        for (const item of drives) {
          const { drive } = item;
          if (
            stopped ||
            passGeneration !== generation ||
            store.getAgent()?.subject !== identity
          )
            return;
          if (remote.includes(item) && !findVaultEnrollment(existing, drive))
            continue;
          const outcome = await ensureVaultBackup(store, drive, deps, { pull });
          if (outcome.status === 'failed' || outcome.status === 'skipped')
            retry(item);
        }
      } catch {
        // Discovery can fail offline; the next bounded retry rechecks it.
        drives.forEach(retry);
      }
    })();
  };

  const schedule = (drive = store.getDrive()) => {
    if (!drive || stopped) return;
    const key = canonicalizeScheme(drive);
    pending.set(key, {
      drive: pending.get(key)?.drive ?? drive,
      embedded: isEmbeddedVaultDrive(store, drive),
    });
    clearTimeout(timer);
    timer = setTimeout(flush, idleMs);
    deadline ??= setTimeout(flush, maxWaitMs);
  };

  const resume = () => {
    pullNext = true;
    schedule();
    flush();
  };

  const onVisibility = () => {
    if (win?.document.visibilityState === 'hidden') {
      flush();

      return;
    }

    // Visible again. Back up as before, and pull unless a pass pulled a
    // moment ago; a pull that is already due (a retry) stays due.
    if (lastPullAt === undefined || Date.now() - lastPullAt >= visiblePullMs) {
      resume();
    } else {
      schedule();
      flush();
    }
  };

  const reset = () => {
    generation++;
    pullNext = true;
    forgetEnrolledVaults();
    pending.clear();
    clearTimeout(timer);
    clearTimeout(deadline);
    timer = deadline = undefined;
    schedule();
  };

  const scheduleResource = (resource: Resource) => {
    const drive = resource.get('https://atomicdata.dev/properties/drive');
    schedule(
      typeof drive === 'string' && drive
        ? drive
        : store.driveOfSubject(resource.subject),
    );
  };

  const unsubscribe = [
    store.on(StoreEvents.ResourceSaved, scheduleResource),
    store.on(StoreEvents.ResourceRemoved, (subject, drive) =>
      schedule(drive ?? store.driveOfSubject(subject)),
    ),
    store.on(StoreEvents.ResourceManuallyCreated, scheduleResource),
    store.on(StoreEvents.DriveChanged, schedule),
    store.on(StoreEvents.AgentChanged, reset),
    onManagedLogout(reset),
    onManagedSessionChanged(reset),
  ];
  // Also catches native-node changes that do not emit browser Store events,
  // and accounts linked after the initial mount. No-change passes upload nothing.
  const periodic = setInterval(resume, options.retryMs ?? AUTO_BACKUP_RETRY_MS);
  win?.document.addEventListener('visibilitychange', onVisibility);
  win?.addEventListener('online', resume);
  schedule();

  return () => {
    stopped = true;
    clearTimeout(timer);
    clearTimeout(deadline);
    clearInterval(periodic);
    pending.clear();
    unsubscribe.forEach(off => off());
    win?.document.removeEventListener('visibilitychange', onVisibility);
    win?.removeEventListener('online', resume);
  };
}
