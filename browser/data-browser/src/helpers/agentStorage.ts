import {
  Agent,
  decodeSecret,
  normalizeSecret,
  SubtleCryptoProvider,
  JSCryptoProvider,
  legacySubjectFromSecret,
} from '@tomic/react';
import { del, get, set, setMany, update } from 'idb-keyval';
import { adoptAgentOnDevice, forgetAgentOnDevice } from './adoptAgent';
import { claimSignedOutSettings } from './agentSettings';
import type { ManagedAccountBinding } from './managed/binding';
import type { DeviceSession } from './managed/api';
import { sameAgentKey } from './verifyAgentSecret';
import {
  clearSessionDbKeys,
  ensureDbKeyOnSignIn,
  trackDbKeySignIn,
  type SignInCredentials,
} from './localDbKey';

export const AGENT_IDB_KEY = 'atomic.agent';

interface StoredAgent {
  keyPair: CryptoKeyPair;
  subject: string;
  /**
   * Carried across restarts because they only exist on the secret, and the
   * secret is read exactly once — at sign-in. Without them a restored Agent
   * looks brand-new to the pre-DID migration, which reads both and returns at
   * its first line, so a returning user's drives are never adopted. The
   * migration then appears to do nothing forever, having run only in the
   * session where the secret was pasted.
   */
  legacySubject?: string;
  initialDrive?: string;
  /**
   * The derived personal-drive DID. Stored because it cannot be recomputed
   * from the non-extractable keypair beside it: deriving it means signing, and
   * WebCrypto signatures are not reproducible (see
   * `Agent.privateDriveSubject`). Written at sign-in, while the secret is
   * still readable.
   */
  privateDrive?: string;
  /**
   * The agent's Cloud Vault proof (see `Agent.vaultProof`). Stored for the
   * same reason as `privateDrive`: WebKit's WebCrypto signs the fixed proof
   * message differently every call, so the keypair beside it cannot reproduce
   * the signature the vault keys were wrapped under. Readable here, but it is
   * one input of two — the wrapped drive keys live on the control plane, behind
   * the account session — and any script on this origin could already ask the
   * non-extractable key to sign.
   */
  vaultProof?: string;
}

/**
 * A readable private key. Stored *only* where SubtleCrypto is unavailable
 * (an insecure context), never beside a non-extractable keypair.
 */
interface StoredAgentFallback {
  privateKey: string;
  subject: string;
  /** See {@link StoredAgent}. */
  legacySubject?: string;
  initialDrive?: string;
  /** See {@link StoredAgent}. */
  privateDrive?: string;
  /** See {@link StoredAgent}. */
  vaultProof?: string;
}

export const AGENT_FALLBACK_KEY = 'atomic.agent.fallback';

function hasSubtleCrypto(): boolean {
  try {
    return (
      typeof globalThis.crypto?.subtle?.importKey === 'function' &&
      typeof globalThis.crypto?.subtle?.sign === 'function'
    );
  } catch {
    return false;
  }
}

/** What the inline script in index.html read, when it ran (see there). */
interface PrereadAgent {
  agent?: StoredAgent;
  fallback?: StoredAgentFallback;
}

declare global {
  interface Window {
    __atomicAgentRead?: Promise<PrereadAgent | undefined>;
  }
}

/**
 * Take the IndexedDB read that index.html started before the app's JavaScript
 * had loaded. Consumed once: a later call (after a sign-in or sign-out) must
 * read the database again. Undefined when the script did not run or its read
 * failed, and the caller then reads as it always did.
 */
async function takePreread(): Promise<PrereadAgent | undefined> {
  if (typeof window === 'undefined') return undefined;

  const pending = window.__atomicAgentRead;
  window.__atomicAgentRead = undefined;

  try {
    return await pending;
  } catch {
    return undefined;
  }
}

export async function getAgentFromIDB(): Promise<Agent | undefined> {
  const preread = await takePreread();
  const readAgent = async () =>
    (preread ? preread.agent : await get(AGENT_IDB_KEY)) as
      | StoredAgent
      | undefined;
  const readFallback = async () =>
    (preread ? preread.fallback : await get(AGENT_FALLBACK_KEY)) as
      | StoredAgentFallback
      | undefined;

  // Try SubtleCrypto first (secure context)
  if (hasSubtleCrypto()) {
    const storedAgent = await readAgent();

    if (storedAgent) {
      try {
        const provider = new SubtleCryptoProvider(storedAgent.keyPair);
        // Prove the stored keypair can actually sign before dropping any
        // readable copy below — a corrupt keypair must not lock the user out.
        await provider.sign('atomic-key-check');

        const agent = new Agent(
          provider,
          storedAgent.subject,
          storedAgent.initialDrive,
        );
        agent.legacySubject = storedAgent.legacySubject;
        agent.privateDrive = storedAgent.privateDrive;
        agent.vaultProof = storedAgent.vaultProof;

        // Heal installs written while the readable key was saved
        // unconditionally: a plaintext copy beside a non-extractable key hands
        // back exactly what non-extractability is meant to withhold.
        await del(AGENT_FALLBACK_KEY);

        return agent;
      } catch (e) {
        console.warn(
          'Failed to load agent with SubtleCrypto, trying fallback:',
          e,
        );
      }
    }
  }

  // Fallback: load from plaintext private key (insecure context)
  const fallback = await readFallback();

  if (fallback) {
    try {
      const agent = new Agent(
        new JSCryptoProvider(fallback.privateKey),
        fallback.subject,
        fallback.initialDrive,
      );
      agent.legacySubject = fallback.legacySubject;
      agent.privateDrive = fallback.privateDrive;
      agent.vaultProof = fallback.vaultProof;

      return agent;
    } catch (e) {
      console.error('Failed to load agent from fallback:', e);
    }
  }

  return undefined;
}

export interface SaveAgentOptions {
  /**
   * Also make this device's embedded node act as this agent (see
   * `helpers/adoptAgent.ts`). Default true — signing in *is* the moment the
   * device takes on an identity. Pass false for agents that must not become the node's identity yet
   * (an invite page that only stores the key).
   */
  adoptOnDevice?: boolean;
}

/**
 * A sealed copy of a "Get started" identity's secret, kept only until the
 * account holds a backup of it. Such an identity has no account yet, so
 * nothing else could ever back it up: the stored key is non-extractable and
 * the secret exists in plaintext only at creation. The AES key is
 * non-extractable, so the copy is useless off this device, but code running
 * on this origin can open it, which it cannot do with the agent key. That is
 * the price of a backup at all, and it ends the moment the account has one:
 * the copy is removed then.
 */
const PENDING_BACKUP_KEY = 'atomic.agent.pending-backup';

interface PendingBackup {
  subject: string;
  key: CryptoKey;
  iv: Uint8Array<ArrayBuffer>;
  ciphertext: ArrayBuffer;
}

/** Keep a sealed copy of `secret` for the account backup. Does nothing without Web Crypto: the fallback record then holds the key. */
export async function keepSecretForBackup(secret: string): Promise<void> {
  secret = canonicalSecret(secret);
  const subject = subjectOfSecret(secret);

  if (!subject || !hasSubtleCrypto()) return;

  const key = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(secret),
  );

  await set(PENDING_BACKUP_KEY, {
    subject,
    key,
    iv,
    ciphertext,
  } satisfies PendingBackup);
}

/** The secret of `agentSubject` for the account backup, or undefined when this device cannot give it. */
export async function readSecretForBackup(
  agentSubject: string,
): Promise<string | undefined> {
  const pending = (await get(PENDING_BACKUP_KEY)) as PendingBackup | undefined;

  if (pending && sameAgentKey(pending.subject, agentSubject)) {
    try {
      const plain = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: pending.iv },
        pending.key,
        pending.ciphertext,
      );

      return new TextDecoder().decode(plain);
    } catch {
      return undefined;
    }
  }

  const fallback = (await get(AGENT_FALLBACK_KEY)) as
    | StoredAgentFallback
    | undefined;

  if (fallback && sameAgentKey(fallback.subject, agentSubject)) {
    return Agent.buildSecret(
      fallback.privateKey,
      fallback.subject,
      fallback.initialDrive,
    );
  }

  return undefined;
}

/** Whether `subject` is a "Get started" identity whose account has no backup. */
export async function isWaitingForBackup(subject: string): Promise<boolean> {
  const pending = (await get(PENDING_BACKUP_KEY)) as PendingBackup | undefined;

  return !!pending && sameAgentKey(pending.subject, subject);
}

/**
 * Drop the sealed copy: the account has a backup now, or the identity left.
 * With `subject`, only when it is that identity's.
 */
export async function forgetSecretForBackup(subject?: string): Promise<void> {
  const pending = (await get(PENDING_BACKUP_KEY)) as PendingBackup | undefined;

  if (!subject || (pending && sameAgentKey(pending.subject, subject)))
    await del(PENDING_BACKUP_KEY);
}

/** Drop the sealed copy of any identity other than `subject`. */
async function forgetSecretForBackupUnlessFor(subject: string | undefined) {
  const pending = (await get(PENDING_BACKUP_KEY)) as PendingBackup | undefined;

  if (pending && !(subject && sameAgentKey(pending.subject, subject))) {
    await del(PENDING_BACKUP_KEY);
  }
}

export async function saveAgentToIDB(
  keyPair: CryptoKeyPair,
  subject: string,
): Promise<void>;
export async function saveAgentToIDB(
  secret: string | undefined,
  options?: SaveAgentOptions,
): Promise<void>;
export async function saveAgentToIDB(
  keyPairOrSecret: CryptoKeyPair | string | undefined,
  subjectOrOptions?: string | SaveAgentOptions,
): Promise<void> {
  const subject =
    typeof subjectOrOptions === 'string' ? subjectOrOptions : undefined;
  const options =
    typeof subjectOrOptions === 'object' ? subjectOrOptions : undefined;

  if (keyPairOrSecret === undefined) {
    const leaving = (await readStoredRecord())?.subject;
    await del(AGENT_IDB_KEY);
    await del(AGENT_FALLBACK_KEY);
    await forgetSecretForBackup();

    // A copy may have been kept when another account was used in between.
    if (leaving) {
      await dropKeptEntry(leaving);
      await forgetAgentOnDevice(leaving);
    }

    // Sign-out: drop the session copy of the local-database encryption
    // key. The wrapped copy survives, so the encrypted OPFS cache becomes
    // readable again on the owning agent's next sign-in — while this
    // signed-out session can no longer open it. Accounts kept on this device
    // are not signed out, and may have no other copy of theirs.
    await clearSessionDbKeys(
      (await readPreviousIdentities()).map(entry => entry.subject),
    );

    return;
  }

  if (typeof keyPairOrSecret === 'string') {
    // Keep the canonical spelling, never a pasted one with quotes or
    // invisible characters: other code reads the stored secret with `atob`.
    keyPairOrSecret = canonicalSecret(keyPairOrSecret);
    const stored = storeSecret(keyPairOrSecret);
    // Announced before anything is awaited: callers often set the agent first,
    // and the database opener that event starts must know a sign-in is about
    // to deliver this agent's key (see `waitForSessionDbKey`).
    const signingIn = subjectOfSecret(keyPairOrSecret);

    if (signingIn) trackDbKeySignIn(signingIn, stored);

    await stored;
    await forgetSecretForBackupUnlessFor(signingIn);

    // In use now, so no longer one of the others.
    if (signingIn) {
      claimSignedOutSettings(signingIn);
      await dropKeptEntry(signingIn);
    }

    // The device now holds this agent; its node should sign as this agent too.
    // Best-effort and last, so a node that isn't up yet can't block sign-in.
    if (options?.adoptOnDevice !== false) {
      await adoptAgentOnDevice(
        keyPairOrSecret,
        (await readPreviousIdentities()).map(entry => entry.subject),
      );
    }

    return;
  }

  if (!subject) {
    throw new Error('Subject is required');
  }

  await forgetSecretForBackupUnlessFor(subject);

  // Preserve the secret-only fields: this overload re-stores a keypair and
  // has no secret to re-derive them from, and dropping them would silently
  // disable the migration for a returning user.
  const previous = (await get(AGENT_IDB_KEY)) as StoredAgent | undefined;

  await set(AGENT_IDB_KEY, {
    keyPair: keyPairOrSecret,
    subject,
    legacySubject:
      previous?.subject === subject ? previous.legacySubject : undefined,
    initialDrive:
      previous?.subject === subject ? previous.initialDrive : undefined,
    privateDrive:
      previous?.subject === subject ? previous.privateDrive : undefined,
    vaultProof: previous?.subject === subject ? previous.vaultProof : undefined,
  } satisfies StoredAgent);
}

/** `normalizeSecret`, or `secret` as is when it cannot be read (the caller then refuses it). */
function canonicalSecret(secret: string): string {
  try {
    return normalizeSecret(secret);
  } catch {
    return secret;
  }
}

/**
 * The agent subject a secret signs in as (the same one `storeSecret` stores),
 * or undefined when the secret cannot be read.
 */
function subjectOfSecret(secret: string): string | undefined {
  try {
    return decodeSecret(secret).subject;
  } catch {
    return undefined;
  }
}

/** Persist the agent's key, preferring a non-extractable keypair. */
async function storeSecret(secret: string): Promise<void> {
  // The secret is a base64-encoded JSON containing { privateKey, subject }.
  // The raw private key is needed below for the JS fallback record, and to
  // derive the wrapping key for the local-database encryption key — this is
  // the only moment it passes through JS once the keypair is stored
  // non-extractably.
  const decoded = decodeSecret(secret);
  // Derived here, once, from the raw key — the stored keypair cannot
  // reproduce it. See `StoredAgent.privateDrive`.
  const privateDrive = await Agent.privateDriveSubjectFromSecret(secret);
  const vaultProof = await Agent.vaultProofFromSecret(secret);

  {
    // Prefer the non-extractable keypair. Once stored this way the private key
    // cannot be read back out of IndexedDB by anything running on this origin,
    // so no readable copy may be left beside it.
    if (hasSubtleCrypto()) {
      try {
        const [keyPair, resolvedSubject] =
          await SubtleCryptoProvider.createKeysFromSecret(secret);
        await set(AGENT_IDB_KEY, {
          keyPair,
          subject: resolvedSubject,
          legacySubject: legacySubjectFromSecret(secret),
          initialDrive: decoded.initialDrive,
          privateDrive,
          vaultProof,
        } satisfies StoredAgent);
        await del(AGENT_FALLBACK_KEY);

        await ensureLocalDbKey(resolvedSubject, {
          privateKey: decoded.privateKey,
          vaultProof,
        });

        return;
      } catch {
        // SubtleCrypto refused the key — fall through to the readable record.
      }
    }

    // Insecure context (plain-HTTP self-hosted origin): Web Crypto is absent,
    // so a readable key is the only way to sign at all. The secret is no more
    // exposed than the unencrypted connection already carrying it.
    const [, newSubject] = JSCryptoProvider.fromSecret(secret);
    await set(AGENT_FALLBACK_KEY, {
      privateKey: decoded.privateKey,
      subject: newSubject,
      legacySubject: legacySubjectFromSecret(secret),
      initialDrive: decoded.initialDrive,
      privateDrive,
      vaultProof,
    } satisfies StoredAgentFallback);
    // Drop a keypair from a previous account, so it can't be loaded instead.
    await del(AGENT_IDB_KEY);

    await ensureLocalDbKey(newSubject, {
      privateKey: decoded.privateKey,
      vaultProof,
    });
  }
}

/**
 * Set up this agent's local-database encryption key (unwrap the durable copy,
 * or create one). Best-effort: a failure here degrades to a fresh cache key,
 * never blocks sign-in.
 */
async function ensureLocalDbKey(
  subject: string,
  credentials: SignInCredentials,
): Promise<void> {
  try {
    await ensureDbKeyOnSignIn(subject, credentials);
  } catch (e) {
    console.warn('Failed to prepare local database key:', e);
  }
}

const PREVIOUS_IDENTITIES_KEY = 'atomic.previousIdentities';

const keptListeners = new Set<() => void>();
const keptChanged = () => keptListeners.forEach(listener => listener());

/** Runs when an account was kept or dropped in this tab. */
export function onKeptAccountsChanged(listener: () => void): () => void {
  keptListeners.add(listener);

  return () => void keptListeners.delete(listener);
}

/**
 * What a kept account needs besides its key to be shown in a list and opened
 * where it was left. Entries the reconcile gate archives, and older ones, have
 * none.
 */
export interface KeptAccountDetails {
  name?: string;
  /** Its atomic.place address. */
  address?: string;
  emoji?: string;
  /** Profile picture, as a data URL: the resource is not readable from
   * another account. */
  picture?: string;
  /** The drive that was open. */
  drive?: string;
  server?: { url: string; explicit: boolean };
  /** The hosting account this agent belongs to. */
  binding?: ManagedAccountBinding;
  /** The account session of a linked device (a cookie session is ended). */
  deviceSession?: DeviceSession;
}

/**
 * An identity kept on this device beside the active one: replaced by the
 * account's identity, or set aside to use another account. In IndexedDB rather
 * than localStorage: a non-extractable keypair survives structured clone but
 * has no string form, and in a secure context that keypair is all there is —
 * the secret itself is gone.
 */
export interface PreviousIdentity {
  subject: string;
  savedAt: number;
  /** The stored record as it was, keypair (or readable key) included. */
  record: StoredAgent | StoredAgentFallback;
  /** Only where the key was readable (insecure context). */
  secret?: string;
  /**
   * Unhosted drives. They live in this identity's own encrypted database,
   * so they are reachable only by using it again.
   */
  unhostedDrives: string[];
  details?: KeptAccountDetails;
  /** Its sealed secret (see {@link keepSecretForBackup}), while its account
   * has no backup yet. */
  pendingBackup?: PendingBackup;
}

/**
 * The stored record keeps the historical field name `localOnlyDrives`: a tab
 * still on an older build, or a rollback, spreads it, and would throw on a
 * record without it. Only these two functions translate to and from the
 * `unhostedDrives` the rest of the app uses.
 */
type StoredPreviousIdentity = Omit<PreviousIdentity, 'unhostedDrives'> & {
  localOnlyDrives: string[];
};

const fromStored = ({
  localOnlyDrives,
  ...entry
}: StoredPreviousIdentity): PreviousIdentity => ({
  ...entry,
  unhostedDrives: localOnlyDrives ?? [],
});

const toStored = ({
  unhostedDrives,
  ...entry
}: PreviousIdentity): StoredPreviousIdentity => ({
  ...entry,
  localOnlyDrives: unhostedDrives,
});

export async function readPreviousIdentities(): Promise<PreviousIdentity[]> {
  const list = (await get(PREVIOUS_IDENTITIES_KEY)) as
    | StoredPreviousIdentity[]
    | undefined;

  return Array.isArray(list) ? list.map(fromStored) : [];
}

/** The agent this device is signed in as, without loading its key. */
async function readStoredRecord(): Promise<
  StoredAgent | StoredAgentFallback | undefined
> {
  return (
    ((await get(AGENT_IDB_KEY)) as StoredAgent | undefined) ??
    ((await get(AGENT_FALLBACK_KEY)) as StoredAgentFallback | undefined)
  );
}

export async function readStoredAgentSubject(): Promise<string | undefined> {
  return (await readStoredRecord())?.subject;
}

/**
 * Copy the stored agent `subject` aside before another identity overwrites
 * it, so switching never locks anything away. Archiving the same identity
 * again refreshes its entry and adds the drives it did not list yet.
 *
 * Throws when the device holds no key for `subject`: switching would then
 * lose the identity for good, which the caller must not do silently.
 */
export async function archiveStoredAgent(
  subject: string,
  unhostedDrives: string[] = [],
  details?: KeptAccountDetails,
): Promise<void> {
  // The same agent is spelled `atomic:agent:` in backups and secrets from
  // before the rename and `did:ad:agent:` once stored, so compare identities,
  // not strings: a strict match made the reconcile gate's handover fail with
  // "no stored key" for a key this device does hold.
  const stored = await readStoredRecord();
  const record =
    stored && sameAgentKey(stored.subject, subject) ? stored : undefined;
  const pending = (await get(PENDING_BACKUP_KEY)) as PendingBackup | undefined;
  const list = await readPreviousIdentities();
  const index = list.findIndex(entry => sameAgentKey(entry.subject, subject));
  const existing = list[index];

  if (!record && !existing) {
    throw new Error(`no stored key for ${subject}`);
  }

  const entry: PreviousIdentity = {
    ...existing,
    // Keep what the device holds, in its own spelling, whichever one was asked for.
    ...(record && {
      subject: record.subject,
      record,
      secret:
        'privateKey' in record
          ? Agent.buildSecret(
              record.privateKey,
              record.subject,
              record.initialDrive,
            )
          : undefined,
      pendingBackup:
        pending && sameAgentKey(pending.subject, subject) ? pending : undefined,
    }),
    savedAt: existing?.savedAt ?? Date.now(),
    unhostedDrives: [
      ...new Set([...(existing?.unhostedDrives ?? []), ...unhostedDrives]),
    ],
    details: { ...existing?.details, ...details },
  };

  list.splice(index < 0 ? list.length : index, 1, entry);
  await set(PREVIOUS_IDENTITIES_KEY, list.map(toStored));
  keptChanged();
}

/**
 * Make the kept account `subject` the stored agent, or with `undefined` leave
 * the device signed out while everything stays kept. One IndexedDB
 * transaction, so a failure leaves the current agent in place, and it refuses
 * to replace an agent that was not archived first.
 */
export async function activateKeptAgent(subject?: string): Promise<void> {
  const list = await readPreviousIdentities();
  const find = (wanted: string) =>
    list.find(entry => sameAgentKey(entry.subject, wanted));
  const entry = subject ? find(subject) : undefined;
  const current = await readStoredRecord();

  if (subject && !entry) throw new Error(`no kept key for ${subject}`);

  if (current && !find(current.subject)) {
    throw new Error(`${current.subject} is not kept yet`);
  }

  const readable = !!entry && 'privateKey' in entry.record;

  await setMany([
    [
      PREVIOUS_IDENTITIES_KEY,
      list.filter(other => other !== entry).map(toStored),
    ],
    [AGENT_IDB_KEY, readable ? undefined : entry?.record],
    [AGENT_FALLBACK_KEY, readable ? entry.record : undefined],
    [PENDING_BACKUP_KEY, entry?.pendingBackup],
  ]);
}

/** Remove the kept copy of `subject`'s key, here and in the desktop node. */
export async function forgetKeptAgent(subject: string): Promise<void> {
  await dropKeptEntry(subject);
  await forgetAgentOnDevice(subject);
  const kept = await readPreviousIdentities();
  const active = await readStoredAgentSubject();
  await clearSessionDbKeys([
    ...kept.map(entry => entry.subject),
    ...(active ? [active] : []),
  ]);
}

async function dropKeptEntry(subject: string): Promise<void> {
  if ((await readPreviousIdentities()).length === 0) return;
  await update<StoredPreviousIdentity[]>(PREVIOUS_IDENTITIES_KEY, list =>
    (list ?? []).filter(entry => !sameAgentKey(entry.subject, subject)),
  );
  keptChanged();
}
