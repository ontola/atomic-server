import {
  AGENT_VAULT_PROOF_MESSAGE,
  type Store,
  decodeB64,
  canonicalizeScheme,
} from '@tomic/lib';
import { managedFetch } from './api';
import { formatBytes } from '../formatBytes';
import { reportIncompleteRestore } from './incompleteRestore';
import {
  blobArrived,
  blobsOf,
  driveFiles,
  filesNotHere,
  type VaultFiles,
} from './vaultFiles';

/**
 * Cloud Vault client: encrypted, blind backup of a drive.
 *
 * The division of labour is deliberate. **WASM does crypto and format, this
 * file does the network.** `vaultExport` hands back bytes that are already
 * sealed; everything here only ever moves ciphertext around. The control plane
 * brokers presigned URLs and never sees a payload, and object bytes go straight
 * to storage rather than through the API — which is why a backup of a large
 * drive does not cost us bandwidth.
 *
 * What that means for reading this file: nothing here can leak drive contents,
 * because nothing here can read them. The security-critical code is in
 * `atomic_lib::vault`; this is plumbing.
 */

/** Signs the fixed derivation message. Satisfied by `@tomic/lib`'s `Agent`. */
export type VaultProofSigner = {
  signBytes(data: Uint8Array): Promise<string>;
  /** The proof computed from the raw key at sign-in, if the agent carries it. */
  vaultProof?: string;
  /**
   * Whether `signBytes` is reproducible. Absent means unknown, which is
   * treated as "prove it" rather than as a promise — see {@link agentVaultProof}.
   */
  signsDeterministically?: boolean;
};

/**
 * The agent's proof, from which its vault key-encryption key is derived.
 *
 * A signature over a fixed message, not the private key. The browser's
 * `CryptoProvider` exposes signing rather than key bytes — deliberately, so
 * hardware-backed and non-extractable keys stay possible. RFC 8032 Ed25519
 * signatures are deterministic, which is what lets every device holding the
 * agent reproduce the same proof and therefore the same key — but that is a
 * property of the implementation, and WebKit's WebCrypto randomizes the nonce.
 * A Safari session signing live got a fresh proof every call: enrolling there
 * wrote a wrapper no device could open, and restoring there failed with "no
 * wrapper in this envelope accepted that credential" against a backup made
 * anywhere else.
 *
 * So the proof the agent computed from its raw key at sign-in wins when it has
 * one. Without it, a live signature is only trusted once it has reproduced
 * itself; a signer that cannot is refused rather than handed a key it will
 * never derive again.
 *
 * It also has exactly one representation, unlike "the agent secret", which in
 * this codebase means the base64 blob, the `privateKey` inside it, or the
 * decoded seed depending on who is asking. Wrapping under one of those and
 * unwrapping with another produced an envelope nothing could open.
 */
export async function agentVaultProof(
  signer: VaultProofSigner,
  proofMessage: Uint8Array,
): Promise<Uint8Array> {
  if (
    signer.vaultProof &&
    bytesEqual(proofMessage, AGENT_VAULT_PROOF_MESSAGE)
  ) {
    return checkedSignature(signer.vaultProof);
  }

  const first = await signer.signBytes(proofMessage);

  // Only a signer that positively declares itself deterministic is taken at
  // its word. `false` and "didn't say" both have to reproduce the signature
  // before it is allowed to become a key: an unknown signer that turns out to
  // randomize is exactly the case this guard exists for, and trusting silence
  // is how one would get past it.
  if (signer.signsDeterministically !== true) {
    const second = await signer.signBytes(proofMessage);

    if (second !== first) {
      throw new Error(
        'This browser signs differently every time, so it cannot reproduce ' +
          'the credential your backups are wrapped under. Sign in with your ' +
          'recovery code or secret again on this browser to fix that.',
      );
    }
  }

  return checkedSignature(first);
}

function checkedSignature(signatureB64: string): Uint8Array {
  const signature = new Uint8Array(decodeB64(signatureB64));

  if (signature.length !== 64) {
    throw new Error(
      `Expected a 64-byte agent signature, got ${signature.length} bytes.`,
    );
  }

  return signature;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

/** One confirmed object, from `GET /api/cloud-vault/{drive}/objects`. */
export type VaultObject = {
  object_id: string;
  object_key: string;
  kind: string;
  size_bytes: number;
  key_epoch: number;
  lane_device_pubkey: string | null;
  segment: number | null;
  /** Keyed BLAKE3 hex id of the whole file, for `kind: 'blob'` (a file chunk). */
  content_hash?: string | null;
};

type UploadUrl = {
  already_stored?: boolean;
  object_id: string;
  object_key: string;
  url: string;
  method: string;
  headers: [string, string][];
  size_bytes: number;
};

type DownloadUrl = {
  object_id: string;
  object_key: string;
  url: string;
};

export type VaultEnrollment = {
  drive_name?: string | null;
  drive_emoji?: string | null;
  id: string;
  drive_subject: string;
  /** The agent that enrolled it; an account may hold several agents' drives. */
  agent_subject?: string;
  drive_pseudonym: string;
  status: string;
  used_bytes: number;
  quota_bytes: number;
  last_backup_at: number | null;
  /**
   * The key epoch this drive's uploads must be sealed under. Bumped by a
   * re-key; the control plane refuses objects declaring any other epoch.
   *
   * Optional only for the deploy window in which a control plane predating
   * epoch tracking is still answering — callers read it as `?? 1`, the epoch
   * every drive started at.
   */
  key_epoch?: number;
};

/**
 * What a backup pass did about file bytes. Files are sealed on this device
 * like everything else and stored once per vault, by a keyed hash of their
 * contents. A file in chunks is one file here, whatever is stored for it.
 */
export type BlobBackupOutcome = {
  /** Files whose sealed bytes this pass uploaded. */
  uploaded: number;
  /** Files this vault already holds. */
  alreadyStored: number;
  /**
   * Files a File resource points at but this device does not have (or whose
   * bytes do not match). They cannot be backed up from here.
   */
  missing: number;
  /** Files larger than a vault can store. */
  tooLarge: number;
  /** Sealed bytes uploaded. */
  bytesUploaded: number;
};

export type BackupOutcome =
  | { status: 'nothing-to-do'; blobs?: BlobBackupOutcome }
  | {
      status: 'backed-up';
      blobs?: BlobBackupOutcome;
      /** `'pack'` for an incremental delta, `'checkpoint'` for a fresh anchor. */
      kind: SegmentKind;
      resources: number;
      /**
       * Resources this pass skipped because they had not changed since the last
       * one. On a healthy incremental pass this is nearly the whole drive.
       */
      unchanged: number;
      bytes: number;
      objectKey: string;
    };

export type SegmentKind = 'pack' | 'checkpoint';

export type RestoreOutcome = {
  packsRead: number;
  resourcesRestored: number;
  tombstonesApplied: number;
  /** Objects the newest checkpoint subsumed, so they were never read. */
  objectsSkipped: number;
  /**
   * Objects that would not open. Non-zero means part of the vault is corrupt or
   * foreign — everything else still restored, and reporting a clean restore
   * without mentioning this would be a lie.
   */
  objectsUnreadable: number;
  /**
   * Entries and deletions left out because they belong to another drive than
   * the one restored. Only counted when the import was given the drive.
   */
  outOfScope?: number;
  /**
   * Subjects the import wrote to, and those it deleted. The import writes the
   * local database directly, so a store that holds one of them in memory has
   * to merge it (`Store.mergeFromLocalDatabase`).
   */
  changedSubjects?: string[];
  removedSubjects?: string[];
  /**
   * The subjects among `changedSubjects` whose stored document took the place
   * of the one stored before: a resource re-created after a deletion. A copy
   * in memory is the deleted resource, so the store drops it and reads the
   * stored document instead of merging.
   */
  replacedSubjects?: string[];
  /** File bytes. Absent when files were not restored (backup file, no drive). */
  blobs?: BlobRestoreOutcome;
  /**
   * The file bytes still being fetched, instead of `blobs`, for a caller that
   * asked for `filesInBackground`. Rejects when the session or the network is
   * lost.
   */
  files?: Promise<BlobRestoreOutcome | undefined>;
};

/**
 * Bring the copies a store holds in memory up to date after an import wrote
 * the local database. Every import needs this, a restore as much as a pull:
 * a copy left as it was is written back whole by its next save, over what the
 * import brought in.
 */
export async function mergeImportedIntoStore(
  store: Pick<Store, 'mergeFromLocalDatabase' | 'notifyBulkApplied'>,
  imported: {
    changedSubjects?: string[];
    removedSubjects?: string[];
    replacedSubjects?: string[];
  },
): Promise<void> {
  const changed = imported.changedSubjects ?? [];
  const removed = imported.removedSubjects ?? [];
  const replaced = imported.replacedSubjects ?? [];

  if (changed.length || removed.length) {
    await store.mergeFromLocalDatabase(changed, removed, replaced);
    // New children are only in the database. Merging open resources cannot
    // tell a mounted collection (such as the sidebar) to query them again.
    store.notifyBulkApplied();
  }
}

/**
 * What restoring file bytes did. Every referenced file lands in one bucket,
 * and one stored in chunks is one file.
 */
export type BlobRestoreOutcome = {
  restored: number;
  /** Already on this device. */
  present: number;
  /** A File resource names it, but the vault has no copy. */
  missing: number;
  /**
   * Found, but a chunk was missing or the bytes did not match the file's hash.
   * Reported rather than stored: nothing unverified reaches the file store.
   */
  unreadable: number;
};

/** What a `VaultCheckpointRecord` looks like on the wire. */
export type VaultCheckpoint = {
  /**
   * The id a snapshot is listed under in `usage.snapshots`. Optional only
   * because older control planes may not send it.
   */
  id?: string;
  checkpoint_n: number;
  /** Device pubkey → last inclusive segment this checkpoint provably holds. */
  coverage: Record<string, number>;
  checkpoint_object_id: string;
  created_at: number;
};

/**
 * The subset of the WASM `ClientDb` this module needs.
 *
 * Declared structurally rather than imported so this file does not depend on
 * which wasm binding module the host wires up — the worker and the tests pass
 * different ones.
 */
export type VaultBlobDb = {
  /**
   * Every file the drive references, by its hash in lower-case hex, with the
   * hashes of the chunks it is cut into. None for a file that is one blob.
   * Reads the whole drive.
   */
  vaultFileChunks(
    driveSubject: string,
  ): Promise<Map<string, string[]>> | Map<string, string[]>;
  vaultBlobPresent(hash: string): Promise<boolean> | boolean;
  /**
   * Load a local file (verified against its hash), derive its id in this vault
   * and say how it is chunked. The db holds that one file until the next open
   * or `vaultBlobClose`.
   */
  vaultBlobOpen(
    hash: string,
    key: Uint8Array,
    keyEpoch: number,
  ): Promise<VaultBlobPlan> | VaultBlobPlan;
  /** One chunk of the opened file, sealed under the drive key. */
  vaultBlobChunk(
    hash: string,
    key: Uint8Array,
    keyEpoch: number,
    index: number,
  ): Promise<Uint8Array> | Uint8Array;
  vaultBlobClose(): Promise<void> | void;
  /**
   * Open one stored file from its sealed chunks and store it when one of the
   * `wanted` plain hashes names it. Nothing is written otherwise.
   */
  vaultBlobRestore(
    key: Uint8Array,
    keyEpoch: number,
    blobId: string,
    chunks: Uint8Array[],
    wanted: string[],
  ): Promise<VaultBlobRestoreResult> | VaultBlobRestoreResult;
};

export type VaultBlobRestoreResult = {
  status: 'restored' | 'unreferenced' | 'unreadable';
  /** Which file it is, whenever it opened. */
  hash?: string | null;
};

export type VaultBlobPlan = {
  status: 'ready' | 'missing' | 'tooLarge';
  size: number;
  /** The file's id in this vault (keyed BLAKE3 hex). */
  blobId: string;
  /** `length` is plaintext; `sealedLength` is what is uploaded and charged. */
  chunks: {
    index: number;
    offset: number;
    length: number;
    sealedLength: number;
  }[];
};

export type VaultCapableDb = Partial<VaultBlobDb> & {
  /** Present on the browser ClientDb; lets a restore check what landed. */
  getResourceWithSnapshot?(
    subject: string,
  ): Promise<{ jsonAd: string | null; snapshot: Uint8Array | null }>;
  vaultExport(
    driveSubject: string,
    key: Uint8Array,
    keyEpoch: number,
    drivePseudonym: string,
    devicePubkey: string,
    segment: number,
    checkpointN: number,
    driveHasCheckpoint: boolean,
    observedLanes: Record<string, number>,
    /**
     * A checkpoint keeps only each resource's current state (shallow
     * snapshots, no signed envelopes). Ignored by delta packs. Omit for the
     * default, which keeps the whole edit history.
     */
    currentStateOnly?: boolean,
    /**
     * The control plane's `max_object_parts`: an object larger than one may
     * be cut into that many parts. Omit for one object, whatever its size (a
     * database that cannot cut objects ignores it).
     */
    maxObjectParts?: number,
  ): Promise<{
    objectKey: string;
    /** The whole object, or the head of one in `parts`. */
    sealed: Uint8Array;
    kind: SegmentKind;
    resources: number;
    unchanged: number;
    tombstones: number;
    /** Checkpoints only; published verbatim to the control plane. */
    coverage: Record<string, number>;
    /**
     * Checkpoints only: earlier checkpoint numbers this one provably contains.
     * Published with the coverage; the control plane deletes them.
     */
    contains?: number[];
    /**
     * The parts of an object too large for one, in order. Fetch each with
     * `vaultExportPart`; every part is stored before the head.
     */
    parts?: { objectKey: string; sealedLength: number }[];
    /** Every sealed byte, head and parts. */
    bytes?: number;
    /** More parts than allowed: nothing was sealed and the lane did not move. */
    tooLarge?: boolean;
    /**
     * The most this export stores in parts, as the database applied it (the
     * lower of the control plane's parts and its own). Absent when objects
     * are not cut.
     */
    maxBytes?: number;
  } | null>;
  /** One part of an export, sealed. Handed over once. */
  vaultExportPart?(objectKey: string): Promise<Uint8Array> | Uint8Array;
  /** Drop what is left of the parts of the export whose head is `objectKey`. */
  vaultExportClose?(objectKey: string): Promise<void> | void;
  vaultImport(
    key: Uint8Array,
    keyEpoch: number,
    drivePseudonym: string,
    devicePubkey: string,
    objects: { objectKey: string; sealed: Uint8Array }[],
    /**
     * The drive being restored. With it, entries outside that drive are left
     * out and counted as `outOfScope`. Omit only when the drive is unknown.
     */
    driveSubject?: string,
  ): Promise<RestoreOutcome>;
  /**
   * The lane this database writes, and the last segment it saw confirmed,
   * given the lanes `GET /state` reports (`begin_lane` in
   * `lib/src/vault/lane.rs`). Everything below that takes a `devicePubkey`
   * takes this lane.
   */
  vaultLane(
    drivePseudonym: string,
    laneHeads: Record<string, number>,
  ):
    | Promise<{ lane: string; segment: number }>
    | { lane: string; segment: number };
  /** What a pull has to download (`plan_pull` in `lib/src/vault/sync.rs`). */
  vaultPullPlan(
    drivePseudonym: string,
    devicePubkey: string,
    laneHeads: Record<string, number>,
    objectKeys?: string[],
    /** The highest `checkpoint_n` in `GET /state`; read while nothing is listed. */
    publishedCheckpoint?: number,
    /** `GET /state`'s `unsuperseded_checkpoints`: older ones to catch up on. */
    unsupersededCheckpoints?: number[],
  ): Promise<{ behind: boolean; objects: string[]; anchor?: string | null }>;
  /** Marks a sealed segment as durably stored. See `backupDrive`. */
  vaultCommitSegment(
    drivePseudonym: string,
    devicePubkey: string,
    segment: number,
  ): Promise<void> | void;
};

// A plain function uses Wuchale's non-reactive runtime. Translating directly
// in an Error constructor incorrectly injects a React hook outside a component.
function vaultSessionEndedMessage(): string {
  return 'Your account session has ended. Sign in again to resume backup.';
}

export class VaultSessionEndedError extends Error {
  constructor() {
    super(vaultSessionEndedMessage());
    this.name = /* @wc-ignore */ 'VaultSessionEndedError';
  }
}

function vaultTimeoutMessage(): string {
  return 'Cloud Vault did not answer in time.';
}

/**
 * A Cloud Vault request that did not finish in time. A failure, not a
 * cancellation: the pass it belonged to did not sync, and is tried again on
 * the normal schedule.
 */
export class VaultTimeoutError extends Error {
  constructor() {
    super(vaultTimeoutMessage());
    this.name = /* @wc-ignore */ 'VaultTimeoutError';
  }
}

/**
 * The largest single object the control plane stores. A backup pass writes one
 * object (a delta, or a checkpoint holding the whole drive), so this is also
 * the largest drive history a vault can take in one pass. Mirrors the control
 * plane's own limit; its refusal is recognised as well, in case the two differ.
 */
export const VAULT_MAX_OBJECT_BYTES = 64 * 1024 * 1024;

/**
 * Plaintext per part when a checkpoint or segment is cut into parts, and the
 * most parts a browser cuts one into (`PART_BYTES`, and `MAX_PARTS` for
 * wasm32 in `lib/src/vault/parts.rs`: 8, so 256 MiB). The control plane says
 * how many it takes (`max_object_parts`); the lower of the two applies. The
 * export itself reports the limit it applied (`maxBytes`), which wins.
 */
export const VAULT_PART_BYTES = 32 * 1024 * 1024;
export const VAULT_MAX_OBJECT_PARTS = 8;

/**
 * The largest backup pass a control plane takes from a browser: one object,
 * or as many parts as it and this client allow. Used when the export does
 * not say its own limit.
 */
export function vaultMaxBackupBytes(
  maxObjectParts: number | undefined,
): number {
  const parts = Math.min(maxObjectParts ?? 0, VAULT_MAX_OBJECT_PARTS);

  return parts > 0 ? parts * VAULT_PART_BYTES : VAULT_MAX_OBJECT_BYTES;
}

/**
 * The key of the object a part key belongs to, or the key itself. A head and
 * its parts are downloaded and imported together.
 */
export function vaultObjectHead(objectKey: string): string {
  return objectKey
    .replace(/^(.*\/checkpoints\/ckpt-\d+)\.image\/\d{6}$/, '$1.loro')
    .replace(/^(.*\/lanes\/[^/]+\/seg-\d+)\.part\/\d{6}$/, '$1.pack');
}

/**
 * Cut `objects` (in key order) into batches of about `size`, never putting a
 * head and its parts in different batches.
 */
export function batchVaultObjects<T extends { object_key: string }>(
  objects: T[],
  size: number,
): T[][] {
  const batches: T[][] = [];
  let batch: T[] = [];
  let head: string | undefined;

  for (const object of objects) {
    const next = vaultObjectHead(object.object_key);

    if (batch.length >= size && next !== head) {
      batches.push(batch);
      batch = [];
    }

    batch.push(object);
    head = next;
  }

  if (batch.length) batches.push(batch);

  return batches;
}

/**
 * A backup pass sealed more than the vault can store in one pass: more than
 * one object where the control plane takes no parts, or more than the parts
 * it allows. Nothing was uploaded and the lane did not advance, so the next
 * pass seals the same history again and fails the same way: the drive is not
 * being backed up until it shrinks.
 */
export class VaultObjectTooLargeError extends Error {
  constructor(
    /** `'checkpoint'`: the whole drive. `'pack'`: the changes since the last pass. */
    readonly kind: SegmentKind,
    /** Sealed size of the object. */
    readonly bytes: number,
    readonly limitBytes: number,
  ) {
    super(vaultObjectTooLargeMessage(bytes, limitBytes));
    this.name = /* @wc-ignore */ 'VaultObjectTooLargeError';
  }
}

function vaultObjectTooLargeMessage(bytes: number, limitBytes: number): string {
  return `This backup needs ${formatBytes(bytes)} and Cloud Vault stores at most ${formatBytes(limitBytes)} in one backup, so it was not backed up.`;
}

/** Why the last backup of a drive did not go through. */
export type VaultBackupProblem =
  | {
      kind: 'too-large';
      /** Sealed size of what the last pass could not store. */
      bytes: number;
      limitBytes: number;
      /**
       * The vault held nothing of this drive when the pass ran. Then the drive
       * is not backed up at all; otherwise the vault holds an older copy.
       */
      nothingStored: boolean;
    }
  /** An automatic pass failed, enrolling included; it is tried again. */
  | { kind: 'failed' };

/**
 * What the last backup pass of each drive ran into, when it did not store
 * what it sealed. In memory, per tab: the first pass after a reload finds it
 * again. Kept here, at the one place every pass goes through, so the automatic
 * path, "Back up now" and "Compress" all report the same thing.
 */
const backupProblems = new Map<string, VaultBackupProblem>();
const backupProblemListeners = new Set<(driveSubject: string) => void>();

export function getVaultBackupProblem(
  driveSubject: string | null | undefined,
): VaultBackupProblem | undefined {
  return driveSubject
    ? backupProblems.get(canonicalizeScheme(driveSubject))
    : undefined;
}

/** Called with the drive whose problem appeared or went away. */
export function onVaultBackupProblemChanged(
  listener: (driveSubject: string) => void,
): () => void {
  backupProblemListeners.add(listener);

  return () => {
    backupProblemListeners.delete(listener);
  };
}

/** Record or clear a drive's problem. Only a backup pass (and a test) says so. */
export function setVaultBackupProblem(
  driveSubject: string,
  problem: VaultBackupProblem | undefined,
): void {
  const key = canonicalizeScheme(driveSubject);
  const before = backupProblems.get(key);

  if (!problem && !before) return;

  if (problem) backupProblems.set(key, problem);
  else backupProblems.delete(key);

  for (const listener of [...backupProblemListeners]) listener(driveSubject);
}

/** Only in tests. */
export function forgetVaultBackupProblems(): void {
  backupProblems.clear();
}

/**
 * How long a request to the control plane may take: its answers are small
 * (state, a listing, signed URLs, a confirmation).
 */
export const VAULT_REQUEST_TIMEOUT_MS = 30_000;

/**
 * An upload has no progress to watch, so its deadline grows with its size:
 * this long for the request itself, plus the body at the slowest link worth
 * waiting for.
 */
const UPLOAD_TIMEOUT_BASE_MS = 60_000;
const UPLOAD_MIN_BYTES_PER_MS = 64;

function uploadTimeoutMs(bytes: number): number {
  return UPLOAD_TIMEOUT_BASE_MS + Math.ceil(bytes / UPLOAD_MIN_BYTES_PER_MS);
}

/**
 * Run one request with a deadline. `run` gets a signal that aborts at the
 * deadline or when `signal` does. A pass holds the drive's Web Lock across
 * its requests ({@link withVaultLock}), so one that never settles would keep
 * every tab out of the vault until this one closed. The wait itself ends at
 * the deadline, also for a request that ignores its signal.
 */
async function withDeadline<T>(
  ms: number,
  signal: AbortSignal | null | undefined,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted();
  const abort = new AbortController();
  const onAbort = () => abort.abort(signal?.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new VaultTimeoutError();
      reject(error);
      abort.abort(error);
    }, ms);
  });
  const work = run(abort.signal);
  // The loser of the race still settles; nobody is left to hear it.
  work.catch(() => undefined);

  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * A caller's check that a pass runs while it holds the drive's lock (is this
 * still the same account?). It may ask the network, so it gets the deadline
 * of any other request.
 */
function withinDeadline(
  check: (() => void | Promise<void>) | undefined,
  signal: AbortSignal | undefined,
): (() => Promise<void>) | undefined {
  return (
    check &&
    (() =>
      withDeadline(VAULT_REQUEST_TIMEOUT_MS, signal, async () => {
        await check();
      }))
  );
}

/** The control plane does not offer this route (yet): a 404 or a non-JSON page. */
export class VaultNotAvailableError extends Error {
  constructor() {
    super(vaultNotAvailableMessage());
    this.name = /* @wc-ignore */ 'VaultNotAvailableError';
  }
}

function vaultNotAvailableMessage(): string {
  return 'This is not available on your account yet.';
}

function storageNotAvailableMessage(): string {
  return 'Storage details are not available on your account yet.';
}

/**
 * The next segment of this database's lane is in the vault already: a copy of
 * the database on another computer wrote it. Skipping the number would claim
 * that segment as this device's own, so the pass takes another lane.
 */
class VaultLaneTakenError extends Error {
  constructor(
    readonly lane: string,
    readonly segment: number,
  ) {
    super(
      /* @wc-ignore */ `Segment ${segment} of this lane is already stored.`,
    );
  }
}

/** Turn "the route is missing" into a plain sentence about storage. */
async function storageApi<T>(
  path: string,
  init?: RequestInit & { body?: string },
): Promise<T> {
  try {
    return await api<T>(path, init);
  } catch (e) {
    if (
      e instanceof VaultNotAvailableError ||
      (e instanceof Error && /\(404\)$/.test(e.message))
    ) {
      throw new Error(storageNotAvailableMessage());
    }

    throw e;
  }
}

class VaultRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

function api<T>(
  path: string,
  init?: RequestInit & { body?: string },
): Promise<T> {
  // The deadline covers reading the answer too, not only its headers.
  return withDeadline(VAULT_REQUEST_TIMEOUT_MS, init?.signal, signal =>
    apiRequest<T>(path, { ...init, signal }),
  );
}

async function apiRequest<T>(
  path: string,
  init?: RequestInit & { body?: string },
): Promise<T> {
  const response = await managedFetch(`${path}`, {
    ...init,
    headers: init?.body
      ? { 'Content-Type': 'application/json', ...(init?.headers ?? {}) }
      : init?.headers,
  });

  if (response.status === 401) throw new VaultSessionEndedError();

  if (!response.ok) {
    // The control plane answers 402 when a plan does not cover this, and the
    // body carries an upgrade URL. Surfacing the server's own message beats a
    // generic failure, which is what a user would otherwise see for a billing
    // problem.
    const body = await response.json().catch(() => null);
    throw new VaultRequestError(
      body?.error ?? `Cloud Vault request failed (${response.status})`,
      response.status,
    );
  }

  // A control plane that does not have this route yet can answer with its
  // HTML app shell and a 200. Never let a parse error reach a person.
  try {
    return (await response.json()) as T;
  } catch {
    throw new VaultNotAvailableError();
  }
}

export async function enrollVault(
  driveSubject: string,
  agentSubject: string,
  metadata?: { name?: string; emoji?: string },
  signal?: AbortSignal,
  explicit?: true,
): Promise<VaultEnrollment> {
  const created = await api<{ enrollment: VaultEnrollment }>(
    '/cloud-vault/enroll',
    {
      signal,
      method: 'POST',
      body: JSON.stringify({
        drive_subject: driveSubject,
        agent_subject: agentSubject,
        drive_name: metadata?.name,
        drive_emoji: metadata?.emoji,
        explicit,
      }),
    },
  );

  return created.enrollment;
}

/** Suspended vaults still serve restores during the server's grace window. */
export function canRestoreVaultEnrollment(
  enrollment: VaultEnrollment,
): boolean {
  return enrollment.status === 'active' || enrollment.status === 'suspended';
}

/** Match stored legacy subjects without changing the enrollment's pseudonym. */
export function findVaultEnrollment(
  enrollments: VaultEnrollment[],
  subject: string,
): VaultEnrollment | undefined {
  const canonical = canonicalizeScheme(subject);
  const matches = enrollments.filter(
    enrollment => canonicalizeScheme(enrollment.drive_subject) === canonical,
  );

  // An older client can have created a separate row for the alias. Prefer
  // a live backup over an empty row while keeping the exact match stable.
  const backedUp = matches.filter(
    enrollment =>
      canRestoreVaultEnrollment(enrollment) &&
      enrollment.last_backup_at !== null,
  );
  const candidates = backedUp.length ? backedUp : matches;

  return (
    candidates.find(enrollment => enrollment.drive_subject === subject) ??
    candidates[0]
  );
}

export async function listVaultDrives(): Promise<VaultEnrollment[]> {
  return api<VaultEnrollment[]>('/cloud-vault/drives');
}

/**
 * What any signed-in account may learn about a drive's backup, including one
 * that another account pays for. The members' view of a vault they do not own:
 * that it exists and who made it, never how to manage it.
 */
export type VaultDriveSummary =
  | { enabled: false }
  | {
      enabled: true;
      is_yours: boolean;
      suspended: boolean;
      last_backup_at: number | null;
      /** The payer's chosen display name; null when they set none. */
      backed_up_by: string | null;
    };

/** Enrollment alone is not evidence that any backup has arrived. */
export function isBackedUp(summary: VaultDriveSummary): boolean {
  return (
    summary.enabled &&
    !summary.suspended &&
    typeof summary.last_backup_at === 'number'
  );
}

/**
 * A bare drive subject: `atomic:` or `did:ad:` plus a genesis signature, and
 * nothing after it. The control plane decodes that suffix and answers anything
 * else (an agent, an item inside a drive, a legacy https drive) with an error.
 */
export function isVaultDriveSubject(subject: string): boolean {
  return /^(atomic|did:ad):[A-Za-z0-9_+/-]{86}={0,2}$/.test(subject);
}

export async function getVaultDriveSummary(
  driveSubject: string,
): Promise<VaultDriveSummary> {
  // Not a drive, so nothing is backed up under it. Asking would be an error
  // response per render of a page that shows an arbitrary resource.
  if (!isVaultDriveSubject(driveSubject)) return { enabled: false };

  return api<VaultDriveSummary>(
    `/cloud-vault/drive-status?${new URLSearchParams({ drive: driveSubject })}`,
  );
}

export async function disableVault(drivePseudonym: string): Promise<void> {
  await api(`/cloud-vault/${drivePseudonym}/disable`, {
    method: 'POST',
    body: '{}',
  });
}

/**
 * Store this drive's wrapped vault key.
 *
 * The envelope is sealed under the account's agent secret, which never leaves
 * the browser — the control plane holds ciphertext it cannot open, the same
 * boundary as the recovery-secret blob. Storing it is what makes a wiped device
 * recoverable, and it is why enabling backup asks the user to remember nothing.
 */
export async function putVaultKeyEnvelope(
  drivePseudonym: string,
  envelope: string,
  { replace = false, signal }: { replace?: boolean; signal?: AbortSignal } = {},
): Promise<void> {
  await api(`/cloud-vault/${drivePseudonym}/key`, {
    signal,
    method: 'PUT',
    body: JSON.stringify({ envelope, replace }),
  });
}

/** A drive key in hand, and the epoch its envelope wrapped it at. */
export type DriveKeyHandle = {
  driveKey: Uint8Array;
  /**
   * The drive's key epoch when this key was unwrapped. Compared with the
   * epoch the drive reports before every upload: a mismatch means someone
   * re-keyed, and this key must not seal anything new.
   */
  keyEpoch: number;
};

/**
 * The stored envelope together with the epoch it wraps. `key_epoch` is
 * optional on the wire only for a control plane predating epoch tracking; it
 * reads as 1, the epoch every drive started at.
 */
export function getVaultKeyEnvelopeRecord(
  drivePseudonym: string,
  signal?: AbortSignal,
): Promise<{ envelope: string; keyEpoch: number } | null> {
  return withDeadline(VAULT_REQUEST_TIMEOUT_MS, signal, deadline =>
    readVaultKeyEnvelopeRecord(drivePseudonym, deadline),
  );
}

async function readVaultKeyEnvelopeRecord(
  drivePseudonym: string,
  signal: AbortSignal,
): Promise<{ envelope: string; keyEpoch: number } | null> {
  const response = await managedFetch(`/cloud-vault/${drivePseudonym}/key`, {
    signal,
    credentials: 'include',
  });

  if (response.status === 204) return null;

  // Same as `api`: a session that ended mid-pass (sign-out in another tab) is
  // not a failed backup, and callers skip quietly on this error.
  if (response.status === 401) throw new VaultSessionEndedError();

  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(
      body?.error ?? `Could not fetch the vault key (${response.status})`,
    );
  }

  const record = (await response.json()) as {
    envelope?: unknown;
    key_epoch?: unknown;
  };

  // A present-but-unusable envelope must not read as "no key yet": the caller
  // would mint a second key and overwrite the real one, making every existing
  // backup permanently undecryptable.
  if (typeof record.envelope !== 'string' || record.envelope.length === 0) {
    throw new Error('The stored vault key is malformed.');
  }

  return {
    envelope: record.envelope,
    keyEpoch: typeof record.key_epoch === 'number' ? record.key_epoch : 1,
  };
}

/** What `GET /api/cloud-vault/{drive}/state` reports. */
export type VaultDriveState = {
  enrollment: VaultEnrollment;
  /** Device pubkey → last segment number written to that lane. */
  lanes: Record<string, number>;
  checkpoints: VaultCheckpoint[];
  pending_uploads: number;
  confirmed_objects: number;
  /**
   * Confirmed objects still sealed under an epoch before the drive's current
   * one. Non-zero after a re-key means that much history is still readable
   * with the old key, until this client re-seals and drops it.
   */
  stale_epoch_objects?: number;
  /**
   * Most parts one checkpoint or segment may be cut into. Absent on a control
   * plane that takes no parts: then nothing is written in parts.
   */
  max_object_parts?: number;
  /**
   * Older checkpoints the control plane keeps because the newest neither
   * contains nor covers them. A pull with nothing else to fetch applies one
   * this device does not hold, so its next checkpoint contains it and the
   * control plane can remove it. Absent on a control plane that predates it.
   */
  unsuperseded_checkpoints?: number[];
};

/**
 * The checkpoint number this device should claim next.
 *
 * Taken from the server so two devices do not both mint number 1 over an
 * anchorless vault. They still can — the read and the publish are not atomic —
 * and `publish_checkpoint` rejects the loser rather than letting two records
 * claim different coverage over one set of stored bytes.
 */
export function nextCheckpointFor(state: VaultDriveState): number {
  return (
    state.checkpoints.reduce((max, c) => Math.max(max, c.checkpoint_n), 0) + 1
  );
}

/** Read enrollment eligibility without attempting to claim another account's drive. */
export async function canEnrollVault(
  driveSubject: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const result = await api<{ can_enroll: boolean }>(
    '/cloud-vault/eligibility',
    {
      method: 'POST',
      signal,
      body: JSON.stringify({ drive_subject: driveSubject }),
    },
  );

  return result.can_enroll;
}

export async function getVaultState(
  drivePseudonym: string,
  signal?: AbortSignal,
): Promise<VaultDriveState> {
  return api<VaultDriveState>(`/cloud-vault/${drivePseudonym}/state`, {
    signal,
  });
}

/** One row of the storage breakdown, from `GET /api/cloud-vault/{drive}/usage`. */
export type VaultUsageCategory = {
  kind: string;
  objects: number;
  bytes: number;
};

/**
 * What a drive's Cloud Vault storage is made of. The host is blind, so this is
 * by kind of object, never by file or note.
 */
export type VaultUsage = {
  used_bytes: number;
  quota_bytes: number;
  by_kind: VaultUsageCategory[];
  /** Superseded history; freeing it loses nothing. */
  reclaimable_bytes: number;
  reclaimable_objects: number;
  /** Extra bytes kept only so a recently deleted item can come back. */
  undo_window_bytes: number;
  undo_window_objects: number;
  pending_bytes: number;
  unaccounted_bytes: number;
  /**
   * Where the change packs stand. Optional: older control planes do not send
   * it. The pack categories below are disjoint.
   */
  history?: VaultHistoryUsage;
  /** Stored snapshots, newest first. Optional: older control planes omit it. */
  snapshots?: VaultSnapshotUsage[];
};

/** One stored snapshot. Older ones are removed automatically. */
export type VaultSnapshotUsage = {
  id: string;
  created_at: number;
  bytes: number;
  is_latest: boolean;
};

export type VaultHistoryUsage = {
  /** Devices that have written changes to this backup. */
  lanes: number;
  pack_objects: number;
  pack_bytes: number;
  /** The newest change pack of each device. Never freed. */
  tip_objects: number;
  tip_bytes: number;
  /** Changes no snapshot includes yet; freeable once a snapshot covers them. */
  uncovered_objects: number;
  uncovered_bytes: number;
  /** Covered by a snapshot, kept so recently deleted items can be recovered. */
  in_undo_window_objects: number;
  in_undo_window_bytes: number;
  /** Can be removed right now. */
  freeable_objects: number;
  freeable_bytes: number;
  checkpoint_objects: number;
  anchor_covers_lanes: number;
};

export type VaultFreeUpResult = {
  pruned: number;
  blobs_pruned: number;
  bytes_reclaimed: number;
  delete_failures: number;
};

export async function getVaultUsage(
  drivePseudonym: string,
  signal?: AbortSignal,
): Promise<VaultUsage> {
  return storageApi<VaultUsage>(`/cloud-vault/${drivePseudonym}/usage`, {
    signal,
  });
}

/**
 * Free reclaimable storage now. `includeUndoWindow` also gives up the chance to
 * bring back recently deleted items, so it is only ever passed when the person
 * chose that.
 */
export async function freeUpVaultStorage(
  drivePseudonym: string,
  includeUndoWindow: boolean,
): Promise<VaultFreeUpResult> {
  return storageApi<VaultFreeUpResult>(
    `/cloud-vault/${drivePseudonym}/free-up`,
    {
      method: 'POST',
      body: JSON.stringify({ include_undo_window: includeUndoWindow }),
    },
  );
}

/** What {@link compactVaultBackup} did, for the screen to report. */
export type CompactResult = {
  freed: VaultFreeUpResult;
  /** Bytes of the checkpoint written first, so the net gain can be shown. */
  checkpointBytes: number;
};

/**
 * Collapse the backup's change chain into one fresh checkpoint, then free what
 * that checkpoint made redundant.
 *
 * The order is the safety property. The control plane only prunes a delta once
 * a *published* checkpoint covers it, and this device only calls free-up after
 * its own checkpoint pass finished, so a failure at any step leaves the old
 * chain intact. In particular, if the checkpoint does not happen, free-up is
 * never called: freeing against an older anchor would still be safe, but
 * "compress" would then report success while doing none of what was asked.
 *
 * `includeUndoWindow` is the irreversible variant; it must only be passed after
 * the person confirmed it, and it also makes the new checkpoint a shallow one:
 * the backup keeps each item's current state and none of its edit history.
 * Devices keep the history they hold. Plain compression keeps the history.
 * This touches the backup only, never the live drive.
 */
export async function compactVaultBackup({
  runBackup,
  drivePseudonym,
  includeUndoWindow,
}: {
  /**
   * Runs one backup pass with `forceCheckpoint: true`, and with
   * `currentStateOnly` as given.
   */
  runBackup: (options: { currentStateOnly: boolean }) => Promise<BackupOutcome>;
  drivePseudonym: string;
  includeUndoWindow: boolean;
}): Promise<CompactResult> {
  const outcome = await runBackup({ currentStateOnly: includeUndoWindow });

  if (outcome.status !== 'backed-up' || outcome.kind !== 'checkpoint') {
    throw new Error(
      'The backup could not be compressed right now, so nothing was removed.',
    );
  }

  const freed = await freeUpVaultStorage(drivePseudonym, includeUndoWindow);

  return { freed, checkpointBytes: outcome.bytes };
}

export async function listVaultObjects(
  drivePseudonym: string,
  signal?: AbortSignal,
): Promise<VaultObject[]> {
  return api<VaultObject[]>(`/cloud-vault/${drivePseudonym}/objects`, {
    signal,
  });
}

/**
 * One sealed pass of {@link backupDrive}: seal locally, upload straight to
 * storage, then tell the control plane what landed.
 *
 * The order matters. The object is confirmed only *after* storage accepted it,
 * so a failed upload leaves a reservation that expires rather than usage the
 * user never consumed. Confirming first would make quota drift upward on every
 * dropped connection.
 *
 * The pass may produce either an incremental **pack** or a **checkpoint**, and
 * `vaultExport` decides which — the cadence lives in Rust so every host makes
 * the same call. A checkpoint takes one extra step: it is *published* after it
 * is confirmed, which is what tells the control plane it may prune the chain
 * the anchor now subsumes. Uploading one without publishing it stores bytes
 * that free nothing.
 */
async function backupSegment({
  db,
  signal,
  driveSubject,
  drivePseudonym,
  devicePubkey,
  driveKey,
  keyEpoch = 1,
  segment,
  checkpointN,
  driveHasCheckpoint,
  forceCheckpoint = false,
  currentStateOnly = false,
  observedLanes,
  maxObjectParts,
  collisionRetries = 0,
  beforeNetworkWrite,
}: {
  db: VaultCapableDb;
  collisionRetries?: number;
  beforeNetworkWrite?: () => Promise<void>;
  signal?: AbortSignal;
  driveSubject: string;
  drivePseudonym: string;
  devicePubkey: string;
  driveKey: Uint8Array;
  keyEpoch?: number;
  segment: number;
  checkpointN: number;
  driveHasCheckpoint: boolean;
  /**
   * Make this pass a full checkpoint even though the vault already has an
   * anchor. Done by telling the exporter there is none, which is the one input
   * it already treats as "this pass must be an anchor": the cursors, lane
   * state and coverage logic all run unchanged, so nothing here needs its own
   * path.
   */
  forceCheckpoint?: boolean;
  /**
   * With a checkpoint, drop the edit history and keep only the current state
   * ("Discard history"). Deltas are unaffected: they carry just the new ops.
   */
  currentStateOnly?: boolean;
  observedLanes: Record<string, number>;
  /**
   * The control plane's `max_object_parts` (`GET /state`). With it, a pass
   * larger than one object is stored in parts; without it, such a pass is
   * refused as too large, as before parts existed.
   */
  maxObjectParts?: number;
}): Promise<BackupOutcome> {
  signal?.throwIfAborted();
  const sealedPack = await db.vaultExport(
    driveSubject,
    driveKey,
    keyEpoch,
    drivePseudonym,
    devicePubkey,
    segment,
    checkpointN,
    driveHasCheckpoint && !forceCheckpoint,
    observedLanes,
    currentStateOnly,
    maxObjectParts,
  );

  try {
    return await uploadSealed();
  } finally {
    // Whatever parts were not handed over are of no further use.
    if (sealedPack?.parts?.length) {
      await db.vaultExportClose?.(sealedPack.objectKey);
    }
  }

  async function uploadSealed(): Promise<BackupOutcome> {
    signal?.throwIfAborted();
    // An untouched drive produces nothing. Since incremental cursors landed
    // this is the ordinary outcome for an idle device rather than a rare one:
    // a pass whose version vectors all match the lane cursor writes no
    // object at all.
    if (!sealedPack) return { status: 'nothing-to-do' };

    const isCheckpoint = sealedPack.kind === 'checkpoint';
    const parts = sealedPack.parts ?? [];
    const totalBytes = sealedPack.bytes ?? sealedPack.sealed.length;

    // The size is known before anything is asked of the control plane, which
    // would refuse it anyway. Stop here with a typed error, so every caller
    // can say that this drive is not being backed up, and why. An object in
    // parts is refused only beyond the parts allowed.
    if (
      sealedPack.tooLarge ||
      (parts.length === 0 && sealedPack.sealed.length > VAULT_MAX_OBJECT_BYTES)
    ) {
      throw new VaultObjectTooLargeError(
        sealedPack.kind,
        totalBytes,
        sealedPack.maxBytes ?? vaultMaxBackupBytes(maxObjectParts),
      );
    }

    if (parts.length > 0 && !db.vaultExportPart) {
      throw new Error(
        'This database cut a backup into parts and cannot hand them over.',
      );
    }

    // Parts first, then the head, in one request: a checkpoint number another
    // device holds then protects every part, and the control plane confirms
    // the head only after its parts.
    const partRequests = parts.map((part, index) =>
      isCheckpoint
        ? {
            kind: 'checkpoint_image',
            size_bytes: part.sealedLength,
            key_epoch: keyEpoch,
            checkpoint_n: checkpointN,
            chunk_index: index,
          }
        : {
            kind: 'pack',
            size_bytes: part.sealedLength,
            key_epoch: keyEpoch,
            lane_device_pubkey: devicePubkey,
            segment,
            chunk_index: index,
          },
    );
    const headRequest = {
      ...(isCheckpoint
        ? { kind: 'checkpoint', checkpoint_n: checkpointN }
        : { kind: 'pack', lane_device_pubkey: devicePubkey, segment }),
      size_bytes: sealedPack.sealed.length,
      key_epoch: keyEpoch,
      ...(parts.length > 0 ? { part_count: parts.length } : {}),
    };

    await beforeNetworkWrite?.();
    signal?.throwIfAborted();
    const { uploads } = await api<{ uploads: UploadUrl[] }>(
      `/cloud-vault/${drivePseudonym}/upload-urls`,
      {
        method: 'POST',
        signal,
        body: JSON.stringify({ objects: [...partRequests, headRequest] }),
      },
    ).catch(error => {
      // A control plane with a lower limit than this client knows of.
      const limit =
        error instanceof VaultRequestError && error.status === 400
          ? /per-object limit of (\d+)/.exec(error.message)
          : null;

      if (!limit) throw error;

      throw new VaultObjectTooLargeError(
        sealedPack.kind,
        totalBytes,
        Number(limit[1]),
      );
    });

    const upload = uploads?.[parts.length];

    if (!upload || uploads.length !== parts.length + 1) {
      throw new Error(
        'The control plane issued no upload URL for this object.',
      );
    }

    // The server decides where an object lives; the client never picks its
    // own location. A mismatch means the two sides disagree about the key
    // layout, which would otherwise only surface as a restore that comes up
    // short.
    const expected = [
      ...parts.map(part => part.objectKey),
      sealedPack.objectKey,
    ];

    uploads.forEach((issued, i) => {
      if (issued.object_key !== expected[i]) {
        throw new Error(
          `Vault key mismatch: control plane issued ${issued.object_key}, client sealed ${expected[i]}`,
        );
      }
    });

    if (uploads.some(issued => issued.already_stored)) {
      // A cancelled pass may have confirmed bytes without publishing its
      // anchor. Those bytes need not match this export. Never overwrite them,
      // publish this export's coverage over them, or advance this export's
      // cursor. The same holds for any part of them.
      if (!isCheckpoint) throw new VaultLaneTakenError(devicePubkey, segment);

      if (collisionRetries >= 8) {
        throw new Error(
          'Vault backup could not reserve a fresh object after 8 collisions.',
        );
      }

      return retryAt(checkpointN + 1);
    }

    // Guard the type rather than assert it. `fetch` accepts any value as
    // `body` and stringifies whatever it does not recognise, so a plain number
    // array — which is what `serde_wasm_bindgen` produces for a `Vec<u8>`
    // unless the boundary is explicit — uploads as the text "1,1,0,0,..."
    // instead of ciphertext. That stores fine, counts fine, and is
    // unrestorable: exactly the kind of success this vault must never report.
    if (!(sealedPack.sealed instanceof Uint8Array)) {
      throw new Error(
        'Vault export returned non-binary data; refusing to upload a corrupt object.',
      );
    }

    // One part at a time, each with its own deadline: the db hands a part
    // over once, so only one sealed part is held here at a time. A part that
    // fails fails the pass: nothing is confirmed, the lane does not move, and
    // the next pass seals and uploads every part again.
    for (const [index, part] of parts.entries()) {
      signal?.throwIfAborted();
      const body = await db.vaultExportPart!(part.objectKey);

      if (
        !(body instanceof Uint8Array) ||
        body.byteLength !== part.sealedLength
      ) {
        throw new Error(
          'Vault export returned a part that does not match its size; refusing to upload it.',
        );
      }

      await putSealed(uploads[index], body, signal);
    }

    await putSealed(upload, sealedPack.sealed, signal);

    await beforeNetworkWrite?.();
    signal?.throwIfAborted();
    // Parts first: the control plane takes the head as "the object is whole"
    // and refuses it while a part is unconfirmed.
    await api(`/cloud-vault/${drivePseudonym}/confirm-upload`, {
      method: 'POST',
      signal,
      body: JSON.stringify({
        confirmations: [
          ...parts.map((part, index) => ({
            object_id: uploads[index].object_id,
            size_bytes: part.sealedLength,
          })),
          { object_id: upload.object_id, size_bytes: sealedPack.sealed.length },
        ],
      }),
    });

    // Publishing is what makes a checkpoint an anchor. Until this lands the
    // control plane has bytes it cannot prune against, so a checkpoint that
    // uploaded and never published costs storage and frees none.
    if (isCheckpoint) {
      await beforeNetworkWrite?.();
      signal?.throwIfAborted();

      try {
        await api(`/cloud-vault/${drivePseudonym}/checkpoint`, {
          method: 'POST',
          signal,
          body: JSON.stringify({
            checkpoint_n: checkpointN,
            coverage: sealedPack.coverage,
            contains: sealedPack.contains ?? [],
            checkpoint_object_id: upload.object_id,
          }),
        });
      } catch (e) {
        // Another device published this number first. Like an occupied key
        // above, that is a collision, not a failure: seal again under the
        // next number. The lane state was not committed, so nothing is
        // skipped.
        if (
          !(e instanceof VaultRequestError && e.status === 409) ||
          collisionRetries >= 8
        ) {
          throw e;
        }

        return retryAt(checkpointN + 1);
      }
    }

    // Only now is the lane's progress official. Sealing parked it; if the
    // upload above had failed, the next pass would retry against the same
    // view of what has been backed up rather than one that assumed success.
    // That matters more than it did before cursors existed: an advanced
    // cursor whose object never landed leaves ops no later delta would ever
    // ship again.
    signal?.throwIfAborted();
    await db.vaultCommitSegment(drivePseudonym, devicePubkey, segment);

    return {
      status: 'backed-up',
      kind: sealedPack.kind,
      resources: sealedPack.resources,
      unchanged: sealedPack.unchanged,
      bytes: totalBytes,
      objectKey: sealedPack.objectKey,
    };
  }

  function retryAt(nextCheckpoint: number): Promise<BackupOutcome> {
    return backupSegment({
      db,
      signal,
      driveSubject,
      drivePseudonym,
      devicePubkey,
      driveKey,
      keyEpoch,
      driveHasCheckpoint,
      forceCheckpoint,
      currentStateOnly,
      observedLanes,
      maxObjectParts,
      checkpointN: nextCheckpoint,
      segment,
      collisionRetries: collisionRetries + 1,
      beforeNetworkWrite,
    });
  }
}

/** PUT one sealed object to its presigned URL, with a deadline by size. */
async function putSealed(
  upload: UploadUrl,
  body: Uint8Array,
  signal: AbortSignal | undefined,
): Promise<void> {
  const put = await withDeadline(
    uploadTimeoutMs(body.byteLength),
    signal,
    deadline =>
      fetch(upload.url, {
        method: 'PUT',
        signal: deadline,
        body: body as BodyInit,
        headers: Object.fromEntries(
          // Content-Length is set by the browser and cannot be assigned;
          // passing it through would throw before the request is made.
          upload.headers.filter(
            ([name]) => name.toLowerCase() !== 'content-length',
          ),
        ),
      }),
  );

  if (!put.ok) {
    throw new Error(`Vault upload failed (${put.status})`);
  }
}

type BackupDriveArgs = Parameters<typeof backupSegment>[0] & {
  /** Bring in what the drive needs and this device lacks. Must not throw. */
  beforeExport?: (signal?: AbortSignal) => Promise<void>;
};

/**
 * Back a drive up: its sealed history, then the sealed bytes of its files.
 *
 * The history pass is {@link backupSegment}. The file pass runs after it, and
 * also when the history had nothing new: a file whose upload failed last time
 * has no commit left to ride on, so only this pass can retry it. A failure in
 * the file pass throws after the history is already committed, so the next
 * pass finds nothing to seal and goes straight back to the files.
 */
export async function backupDrive(
  args: BackupDriveArgs,
): Promise<BackupOutcome> {
  await args.beforeExport?.(args.signal);
  const outcome = await backupSegment(args);
  const blobs = await backupBlobs({
    db: args.db,
    signal: args.signal,
    driveSubject: args.driveSubject,
    drivePseudonym: args.drivePseudonym,
    driveKey: args.driveKey,
    keyEpoch: args.keyEpoch ?? 1,
    beforeNetworkWrite: args.beforeNetworkWrite,
  });

  return blobs ? { ...outcome, blobs } : outcome;
}

/** Objects per `upload-urls` call. A file's chunks always go in one call. */
const BLOB_URL_BATCH_OBJECTS = 16;

/** What a pass did about one blob, the worst first. */
const BLOB_PASSES = [
  'missing',
  'tooLarge',
  'uploaded',
  'alreadyStored',
] as const;

type BlobPass = (typeof BLOB_PASSES)[number];

type ReadyFile = { hash: string; plan: VaultBlobPlan };

type StoredBlobs = Map<string, Set<number>>;

const BLOB_KEY = /\/blobs\/([0-9a-f]{64})\/(\d+)$/;

/** The keyed id and chunk number a blob object belongs to. */
function blobKeyOf(object: VaultObject): { id: string; chunk: number } | null {
  if (object.kind !== 'blob') return null;

  const match = BLOB_KEY.exec(object.object_key);

  return match ? { id: match[1], chunk: Number(match[2]) } : null;
}

function storedBlobs(objects: VaultObject[]): StoredBlobs {
  const stored: StoredBlobs = new Map();

  for (const object of objects) {
    const key = blobKeyOf(object);

    if (key)
      stored.set(key.id, (stored.get(key.id) ?? new Set()).add(key.chunk));
  }

  return stored;
}

function hasAllChunks(
  chunks: Set<number> | undefined,
  expected: number,
): boolean {
  if (
    !chunks ||
    !Number.isSafeInteger(expected) ||
    expected < 1 ||
    chunks.size !== expected
  ) {
    return false;
  }

  for (let i = 0; i < expected; i++) if (!chunks.has(i)) return false;

  return true;
}

type CachedBlob = { id: string; chunks: number };

/** A confirmed prefix is only useful if we also know the expected length. */
function idCache(drivePseudonym: string, keyEpoch: number) {
  const storageKey = `atomic-vault-blob-plans:${drivePseudonym}:${keyEpoch}`;
  let map: Record<string, CachedBlob> = {};

  try {
    map = JSON.parse(localStorage.getItem(storageKey) ?? '{}') ?? {};
  } catch {
    map = {};
  }

  return {
    get: (hash: string): CachedBlob | undefined => map[hash],
    /** The ids of the files known here, other than the given ones. */
    idsExcept: (hashes: Set<string>): Set<string> =>
      new Set(
        Object.entries(map)
          .filter(([hash]) => !hashes.has(hash))
          .map(([, blob]) => blob.id),
      ),
    set: (
      hash: string,
      plan: { blobId: string; chunks: readonly unknown[] },
    ) => {
      map[hash] = { id: plan.blobId, chunks: plan.chunks.length };
    },
    save: () => {
      try {
        localStorage.setItem(storageKey, JSON.stringify(map));
      } catch {
        // Storage unavailable: the next pass reads the files again.
      }
    },
  };
}

type BlobBackupArgs = {
  db: VaultCapableDb;
  signal?: AbortSignal;
  driveSubject: string;
  drivePseudonym: string;
  driveKey: Uint8Array;
  keyEpoch: number;
  beforeNetworkWrite?: () => Promise<void>;
};

const fileBackupQueues = new WeakMap<VaultBlobDb, Promise<void>>();

/**
 * Upload the sealed bytes of every file the drive references and the vault
 * does not hold.
 *
 * Every chunk is encrypted on this device under the drive key before it
 * leaves (`planning/vault-file-blobs.md`), and a file is addressed by a keyed
 * hash of its contents, so identical files in one vault are stored once and
 * identical files in two vaults share nothing. The control plane charges the
 * sealed size of each stored chunk to this vault.
 *
 * A file that is itself in chunks (`vaultFiles.ts`) goes chunk by chunk, each
 * as a file of its own, so an edit sends only the chunks it changed.
 *
 * Chunking, hashing and sealing are `atomic_lib::vault::sync`, reached through
 * the db. Memory: the store returns a file as one value, so the db holds one
 * whole file at a time; JS only ever holds one sealed chunk (8 MiB, at most
 * 64 MiB) of it.
 *
 * This never asks the control plane to drop a file. A local inventory can
 * omit a blob that a retained checkpoint or another device's pack still needs,
 * so deleted files stay in the vault (and keep counting) until a design that
 * accounts for both exists.
 *
 * Returns `undefined` when the db cannot read files (an app without a local
 * store), which is a different answer from "nothing to do".
 */
export async function backupBlobs(
  args: BlobBackupArgs,
): Promise<BlobBackupOutcome | undefined> {
  const { db } = args;

  if (
    !db.vaultFileChunks ||
    !db.vaultBlobOpen ||
    !db.vaultBlobChunk ||
    !db.vaultBlobClose
  ) {
    return undefined;
  }

  const blobDb = db as VaultBlobDb;
  // Browser and native stores cache one open file. Manual and automatic
  // passes may overlap, including passes for different drives in one store.
  const previous = fileBackupQueues.get(blobDb) ?? Promise.resolve();
  const backup = previous.then(() => backupFileBytes({ ...args, db: blobDb }));
  const idle = backup.then(
    () => undefined,
    () => undefined,
  );
  fileBackupQueues.set(blobDb, idle);

  try {
    return await backup;
  } finally {
    if (fileBackupQueues.get(blobDb) === idle) fileBackupQueues.delete(blobDb);
  }
}

async function backupFileBytes({
  db: blobDb,
  signal,
  driveSubject,
  drivePseudonym,
  driveKey,
  keyEpoch,
  beforeNetworkWrite,
}: Omit<BlobBackupArgs, 'db'> & {
  db: VaultBlobDb;
}): Promise<BlobBackupOutcome> {
  const outcome: BlobBackupOutcome = {
    uploaded: 0,
    alreadyStored: 0,
    missing: 0,
    tooLarge: 0,
    bytesUploaded: 0,
  };
  const cache = idCache(drivePseudonym, keyEpoch);

  signal?.throwIfAborted();
  const referenced = await driveFiles(blobDb, driveSubject);
  const stored = storedBlobs(await listVaultObjects(drivePseudonym, signal));
  /** What this pass did about each blob. */
  const done = new Map<string, BlobPass>();

  // This device already knows the id and the vault holds all of it: nothing to
  // read, seal or send. Also covers a device that has no copy of the bytes but
  // did upload them before.
  const isStored = (hash: string) => {
    const known = cache.get(hash);

    return !!known && hasAllChunks(stored.get(known.id), known.chunks);
  };

  /** The chunks of a file, or the whole when that is all this device has. */
  const blobsToSend = async (hash: string, chunks: string[]) => {
    const canGo = async (blob: string) =>
      isStored(blob) || blobDb.vaultBlobPresent(blob);

    for (const chunk of chunks) {
      if (!(await canGo(chunk))) return (await canGo(hash)) ? [hash] : chunks;
    }

    return chunks.length > 0 ? chunks : [hash];
  };

  const batch: ReadyFile[] = [];
  let batchObjects = 0;

  const flush = async () => {
    if (batch.length === 0) return;

    const files = batch.splice(0);

    batchObjects = 0;
    await uploadBlobBatch({
      db: blobDb,
      signal,
      drivePseudonym,
      driveKey,
      keyEpoch,
      files,
      done,
      outcome,
      cache,
      beforeNetworkWrite,
    });
  };

  try {
    const blobsByFile: string[][] = [];

    for (const [hash, chunks] of referenced) {
      blobsByFile.push(await blobsToSend(hash, chunks));
    }

    for (const hash of new Set(blobsByFile.flat())) {
      signal?.throwIfAborted();

      if (isStored(hash)) {
        done.set(hash, 'alreadyStored');
        continue;
      }

      const plan = await blobDb.vaultBlobOpen(hash, driveKey, keyEpoch);

      if (plan.status !== 'ready') {
        done.set(hash, plan.status);
        continue;
      }

      cache.set(hash, plan);
      const have = stored.get(plan.blobId);

      if (plan.chunks.every(c => have?.has(c.index))) {
        done.set(hash, 'alreadyStored');
        continue;
      }

      if (batchObjects + plan.chunks.length > BLOB_URL_BATCH_OBJECTS) {
        await flush();
      }

      batch.push({ hash, plan });
      batchObjects += plan.chunks.length;
    }

    await flush();

    for (const blobs of blobsByFile) {
      const passes = new Set(blobs.map(blob => done.get(blob)));

      // A file is as good as the worst of its blobs.
      outcome[BLOB_PASSES.find(pass => passes.has(pass)) ?? 'missing']++;
    }
  } finally {
    await blobDb.vaultBlobClose();
    cache.save();
  }

  return outcome;
}

async function uploadBlobBatch({
  db,
  signal,
  drivePseudonym,
  driveKey,
  keyEpoch,
  files,
  done,
  outcome,
  cache,
  beforeNetworkWrite,
}: {
  db: VaultBlobDb;
  signal?: AbortSignal;
  drivePseudonym: string;
  driveKey: Uint8Array;
  keyEpoch: number;
  files: ReadyFile[];
  done: Map<string, BlobPass>;
  outcome: Pick<BlobBackupOutcome, 'bytesUploaded'>;
  cache: ReturnType<typeof idCache>;
  beforeNetworkWrite?: () => Promise<void>;
}): Promise<void> {
  await beforeNetworkWrite?.();
  signal?.throwIfAborted();
  const issued = await api<{ uploads: UploadUrl[] }>(
    `/cloud-vault/${drivePseudonym}/upload-urls`,
    {
      method: 'POST',
      signal,
      body: JSON.stringify({
        objects: files.flatMap(({ plan }) =>
          plan.chunks.map(chunk => ({
            kind: 'blob',
            size_bytes: chunk.sealedLength,
            key_epoch: keyEpoch,
            content_hash: plan.blobId,
            chunk_index: chunk.index,
          })),
        ),
      }),
    },
  );

  for (const { hash, plan } of files) {
    signal?.throwIfAborted();
    // The db holds one file at a time; this batch planned several.
    await db.vaultBlobOpen(hash, driveKey, keyEpoch);

    const confirmations: {
      object_id: string;
      size_bytes: number;
      content_hash: string;
    }[] = [];

    for (const chunk of plan.chunks) {
      const objectKey = `/blobs/${plan.blobId}/${String(chunk.index).padStart(6, '0')}`;
      const upload = issued.uploads.find(u => u.object_key.endsWith(objectKey));

      if (!upload) {
        throw new Error(
          `The control plane issued no upload URL for chunk ${chunk.index} of a file.`,
        );
      }

      // This vault already holds this chunk: nothing to send.
      if (upload.already_stored) continue;

      const sealed = await db.vaultBlobChunk(
        hash,
        driveKey,
        keyEpoch,
        chunk.index,
      );

      if (!(sealed instanceof Uint8Array)) {
        throw new Error(
          'Vault returned non-binary file data; refusing to upload a corrupt object.',
        );
      }

      await putBlobChunk(upload, sealed, signal);
      confirmations.push({
        object_id: upload.object_id,
        size_bytes: sealed.length,
        content_hash: plan.blobId,
      });
      outcome.bytesUploaded += sealed.length;
    }

    if (confirmations.length > 0) {
      await beforeNetworkWrite?.();
      signal?.throwIfAborted();
      await api(`/cloud-vault/${drivePseudonym}/confirm-upload`, {
        method: 'POST',
        signal,
        body: JSON.stringify({ confirmations }),
      });
      done.set(hash, 'uploaded');
    } else {
      done.set(hash, 'alreadyStored');
    }

    cache.set(hash, plan);
  }
}

async function putBlobChunk(
  upload: UploadUrl,
  bytes: Uint8Array,
  signal?: AbortSignal,
): Promise<void> {
  const put = await withDeadline(
    uploadTimeoutMs(bytes.byteLength),
    signal,
    deadline =>
      fetch(upload.url, {
        method: upload.method || 'PUT',
        signal: deadline,
        body: bytes as BodyInit,
        headers: Object.fromEntries(
          // Content-Length is set by the browser and cannot be assigned.
          upload.headers.filter(
            ([name]) => name.toLowerCase() !== 'content-length',
          ),
        ),
      }),
  );

  if (!put.ok) {
    throw new Error(`Vault file upload failed (${put.status})`);
  }
}

/** Matches `MAX_URL_BATCH` in the control plane's vault API. */
const DOWNLOAD_URL_BATCH = 64;

/**
 * A download that has not started answering by now, or whose body stopped
 * arriving for this long, fails instead of leaving a restore at 0% or a pull
 * holding the drive's lock. A large body on a slow link may take as long as
 * it needs while bytes keep coming.
 */
const DOWNLOAD_TIMEOUT_MS = 120_000;

/**
 * Download one object and read it with `read`, giving up when nothing arrived
 * for {@link DOWNLOAD_TIMEOUT_MS}.
 */
async function downloadWithStallTimeout<T>(
  url: string,
  signal: AbortSignal | undefined,
  read: (response: Response) => Promise<T>,
  onBytes?: (bytes: number) => void,
): Promise<T> {
  signal?.throwIfAborted();
  const abort = new AbortController();
  const onAbort = () => abort.abort(signal?.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stall: (error: Error) => void = () => undefined;
  const stalled = new Promise<never>((_, reject) => {
    stall = reject;
  });

  const progress = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const error = new VaultTimeoutError();
      stall(error);
      abort.abort(error);
    }, DOWNLOAD_TIMEOUT_MS);
  };

  const work = (async () => {
    const response = await fetch(url, { signal: abort.signal });
    progress();

    // Every chunk of the body counts as progress. Without a stream to watch
    // (an old WebView) the read as a whole gets one more window.
    if (
      !response.ok ||
      !response.body ||
      typeof TransformStream === 'undefined'
    ) {
      return read(response);
    }

    const watched = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          progress();
          onBytes?.(chunk.byteLength);
          controller.enqueue(chunk);
        },
      }),
    );

    return read(
      new Response(watched, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      }),
    );
  })();

  work.catch(() => undefined);
  progress();

  try {
    return await Promise.race([work, stalled]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/** One sealed object as the importer takes it. */
export type SealedObject = { objectKey: string; sealed: Uint8Array };

/**
 * Where restore reads its sealed objects from: the cloud vault, or a backup
 * file on this device. It must return them in the order they are to be applied.
 */
export type RestoreSource = (
  onProgress?: (done: number, total: number) => void,
) => Promise<SealedObject[]>;

/**
 * Download every listed object's body, at most four at a time, in listing order.
 *
 * `read` decides what a body becomes: bytes for a restore, a `Blob` for a
 * backup file (the browser may keep those on disk rather than in memory).
 *
 * `onProgress` counts objects, with what has arrived of the unfinished ones as
 * a fraction by size: a drive is often one large checkpoint, which would
 * otherwise stay at 0% until it is all there. `done` equals `total` only once
 * every body is in.
 */
export async function downloadVaultObjects<T>(
  drivePseudonym: string,
  objects: VaultObject[],
  read: (response: Response) => Promise<T>,
  onProgress?: (done: number, total: number) => void,
  onMissing?: (object: VaultObject) => T,
  signal?: AbortSignal,
): Promise<T[]> {
  if (objects.length === 0) return [];

  // The control plane signs at most DOWNLOAD_URL_BATCH objects per request,
  // and a drive with a longer history refused to restore at all.
  const downloads: DownloadUrl[] = [];

  for (let i = 0; i < objects.length; i += DOWNLOAD_URL_BATCH) {
    const batch = objects.slice(i, i + DOWNLOAD_URL_BATCH);
    const answer = await api<{ downloads: DownloadUrl[] }>(
      `/cloud-vault/${drivePseudonym}/download-urls`,
      {
        method: 'POST',
        signal,
        body: JSON.stringify({ object_ids: batch.map(o => o.object_id) }),
      },
    );
    downloads.push(...answer.downloads);
  }

  // Preserve the server's ordering: `download-urls` answers per request and is
  // not required to echo the order back.
  const urlByKey = new Map(downloads.map(d => [d.object_key, d.url]));
  const fetched = new Array<T>(objects.length);
  let next = 0;
  let completed = 0;
  let failed = false;

  const sizes = objects.map(o => o.size_bytes || 0);
  const totalBytes = sizes.reduce((sum, size) => sum + size, 0);
  const received = new Array<number>(objects.length).fill(0);
  let lastPercent = 0;

  const reportBytes = (index: number, bytes: number) => {
    received[index] = Math.min(sizes[index], received[index] + bytes);
    const share = received.reduce((sum, size) => sum + size, 0) / totalBytes;
    const percent = Math.floor(share * 100);

    // Per percent, not per network chunk.
    if (failed || percent <= lastPercent || percent >= 100) return;

    lastPercent = percent;
    onProgress?.(share * objects.length, objects.length);
  };

  // Hide per-object network latency without opening unbounded requests on a
  // phone. Write by listing index, never completion order.
  await Promise.all(
    Array.from({ length: Math.min(4, objects.length) }, async () => {
      while (!failed && next < objects.length) {
        const index = next++;
        const object = objects[index];

        try {
          const url = urlByKey.get(object.object_key);
          if (!url)
            throw new Error(`No download URL issued for ${object.object_key}`);
          fetched[index] = await downloadWithStallTimeout(
            url,
            signal,
            async response => {
              if (response.ok) return read(response);

              if (
                onMissing &&
                (response.status === 404 || response.status === 410)
              ) {
                return onMissing(object);
              }

              throw new VaultRequestError(
                `Vault download failed for ${object.object_key} (${response.status})`,
                response.status,
              );
            },
            onProgress && totalBytes > 0
              ? bytes => reportBytes(index, bytes)
              : undefined,
          );

          completed++;
          if (totalBytes > 0 && completed < objects.length)
            reportBytes(index, sizes[index]);
          else if (!failed) onProgress?.(completed, objects.length);
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    }),
  );

  return fetched;
}

/** The cloud vault as a {@link RestoreSource}. */
export function cloudRestoreSource(drivePseudonym: string): RestoreSource {
  return async onProgress => {
    // File chunks are restored separately by restoreDriveBlobs.
    const listHistory = async () =>
      (await listVaultObjects(drivePseudonym)).filter(o => o.kind !== 'blob');

    const downloadHistory = async (
      objects: VaultObject[],
    ): Promise<SealedObject[]> => {
      const bodies = await downloadVaultObjects(
        drivePseudonym,
        objects,
        async response => new Uint8Array(await response.arrayBuffer()),
        onProgress,
        // Keep the key so replay can tell whether a checkpoint covers it.
        () => new Uint8Array(0),
      );

      return objects.map((object, i) => ({
        objectKey: object.object_key,
        sealed: bodies[i],
      }));
    };

    const objects = await listHistory();

    try {
      return await downloadHistory(objects);
    } catch (error) {
      // Pruning can remove an object between listing and signing.
      if (!(error instanceof VaultRequestError) || error.status !== 404) {
        throw error;
      }

      const refreshed = await listHistory();

      if (refreshed.length === 0) throw error;

      return downloadHistory(refreshed);
    }
  };
}

/**
 * Restore a drive from its vault into this device's store.
 *
 * Objects are listed from the control plane rather than guessed: keys are
 * reconstructible from the format, but the ids `download-urls` needs are not,
 * so a device that lost its local state can only learn them by asking.
 *
 * The list arrives ordered by key and is applied in that order. Out of order, a
 * later segment's deletion would be applied before the earlier pack that
 * re-creates the resource, and the delete would be undone.
 *
 * `source` replaces the cloud vault, e.g. with a backup file; whatever it
 * returns goes through exactly the same import.
 *
 * **One restore of a drive at a time** from the cloud vault. A call for a drive
 * that is already being restored into this database, with the same key, joins
 * that restore: it hears how far it is, and gets the same outcome. Each caller
 * keeps its own `beforeImport`; one whose check fails is out, and the restore
 * itself stops when nobody is left. The vault's pseudonym is per account, so
 * another account never joins.
 */
export async function restoreDrive(
  args: RestoreDriveArgs,
): Promise<RestoreOutcome> {
  if (args.source) return (await importDriveHistory(args)).outcome;

  const { onProgress, beforeImport, filesInBackground } = args;
  const run = findRunningRestore(args) ?? startRestore(args);
  let leave: (error: unknown) => void = () => undefined;
  const left = new Promise<never>((_, reject) => {
    leave = reject;
  });
  left.catch(() => undefined);
  const caller: RestoreCaller = {
    onProgress,
    beforeImport,
    leave,
    checked: false,
  };
  run.callers.add(caller);
  if (run.progress) onProgress?.(...run.progress);

  const outcome = await Promise.race([run.history, left]);

  // Joined after the others were checked: the documents are in, but this
  // caller may only have them if its own session still stands.
  if (!caller.checked) await beforeImport?.();

  // Files come after the resources that name them.
  const files = Promise.race([run.files, left]);

  if (filesInBackground) {
    files.catch(() => undefined);

    // Once per restore, however many callers joined it.
    if (
      outcome.objectsUnreadable > 0 &&
      outcome.resourcesRestored > 0 &&
      !run.reported
    ) {
      run.reported = true;
      reportIncompleteRestore('history');
    }

    return { ...outcome, files };
  }

  const blobs = await files;

  return blobs ? { ...outcome, blobs } : outcome;
}

type RestoreDriveArgs = {
  db: VaultCapableDb;
  /**
   * The drive being restored. With it the import leaves out anything outside
   * that drive, and (with the cloud vault as the source) the files its File
   * resources reference are restored after the history.
   */
  driveSubject?: string;
  drivePseudonym: string;
  driveKey: Uint8Array;
  keyEpoch?: number;
  /** `downloaded` equals `total` from when the documents are being imported. */
  onProgress?: (downloaded: number, total: number) => void;
  source?: RestoreSource;
  /** False for an older state: nothing is recorded as held by this device. */
  ownLane?: boolean;
  beforeImport?: () => void | Promise<void>;
  /**
   * For a caller that opens the drive right after. Returns as soon as the
   * documents are in, with the files still on their way in `outcome.files`, and
   * tells the person when documents are incomplete. Without it the outcome waits
   * for the files (`blobs`), and the caller says what is missing.
   */
  filesInBackground?: boolean;
};

type RestoreCaller = Pick<RestoreDriveArgs, 'onProgress' | 'beforeImport'> & {
  /** End this caller's restore, and only this caller's. */
  leave: (error: unknown) => void;
  checked: boolean;
};

type RunningRestore = {
  id: string;
  driveKey: Uint8Array;
  callers: Set<RestoreCaller>;
  /** The last progress heard, for whoever joins later. */
  progress?: [downloaded: number, total: number];
  /** Somebody was told that its documents are incomplete. */
  reported?: boolean;
  history: Promise<RestoreOutcome>;
  files: Promise<BlobRestoreOutcome | undefined>;
};

/** The restores whose documents are not in yet, per database. */
const runningRestores = new WeakMap<VaultCapableDb, Set<RunningRestore>>();

function restoreId(args: RestoreDriveArgs): string {
  return JSON.stringify([
    args.drivePseudonym,
    args.driveSubject && canonicalizeScheme(args.driveSubject),
    args.keyEpoch ?? 1,
    args.ownLane ?? true,
  ]);
}

function findRunningRestore(
  args: RestoreDriveArgs,
): RunningRestore | undefined {
  const id = restoreId(args);

  return [...(runningRestores.get(args.db) ?? [])].find(
    run => run.id === id && bytesEqual(run.driveKey, args.driveKey),
  );
}

function startRestore(args: RestoreDriveArgs): RunningRestore {
  const running = runningRestores.get(args.db) ?? new Set();
  runningRestores.set(args.db, running);
  const callers = new Set<RestoreCaller>();
  let refusal: unknown;

  const checkCallers = async () => {
    // Also visits whoever joins while an earlier check is still waiting.
    for (const caller of callers) {
      try {
        await caller.beforeImport?.();
        caller.checked = true;
      } catch (error) {
        refusal = error;
        callers.delete(caller);
        caller.leave(error);
      }
    }

    if (callers.size === 0) {
      // Nobody may join a restore that is about to fail on another's session.
      running.delete(run);

      throw refusal;
    }
  };

  // The caller is added right after this returns, before anything is asked.
  const imported = Promise.resolve().then(() =>
    importDriveHistory({
      ...args,
      onProgress: (downloaded, total) => {
        run.progress = [downloaded, total];
        for (const caller of callers) caller.onProgress?.(downloaded, total);
      },
      beforeImport: checkCallers,
    }),
  );
  const run: RunningRestore = {
    id: restoreId(args),
    driveKey: args.driveKey,
    callers,
    history: imported
      .then(({ outcome }) => outcome)
      .finally(() => running.delete(run)),
    files: imported.then(({ empty }) =>
      empty || !args.driveSubject
        ? undefined
        : restoreDriveFiles({
            db: args.db,
            driveSubject: args.driveSubject,
            drivePseudonym: args.drivePseudonym,
            driveKey: args.driveKey,
            keyEpoch: args.keyEpoch,
            beforeImport: checkCallers,
          }),
    ),
  };
  // Every caller hears a failure through its own promise.
  run.history.catch(() => undefined);
  run.files.catch(() => undefined);
  running.add(run);

  return run;
}

/** Read the sealed history from the vault (or `source`) and import it. */
async function importDriveHistory({
  db,
  driveSubject,
  drivePseudonym,
  driveKey,
  keyEpoch = 1,
  onProgress,
  source,
  ownLane = true,
  beforeImport,
}: RestoreDriveArgs): Promise<{ outcome: RestoreOutcome; empty: boolean }> {
  const fetched = await (source ?? cloudRestoreSource(drivePseudonym))(
    onProgress,
  );

  if (fetched.length === 0) {
    await beforeImport?.();

    return {
      empty: true,
      outcome: {
        packsRead: 0,
        resourcesRestored: 0,
        tombstonesApplied: 0,
        objectsSkipped: 0,
        objectsUnreadable: 0,
      },
    };
  }

  // Every lane, not just this device's: each device appends only to its own,
  // so importing one would silently drop the rest of the drive's history.
  //
  // The order this list arrives in is not the order it is applied in. The
  // importer reads the newest checkpoint first, then uses its coverage and
  // observed maps to decide what to replay and when — see `plan_restore` in
  // `lib/src/vault/sync.rs`. Passing everything and letting it choose is what
  // keeps that decision in one place rather than duplicated here in JS.
  const outcome = await withVaultLock(drivePseudonym, undefined, async () => {
    // The import records what this device now holds under its own lane. That
    // is what lets a checkpoint it publishes later cover the other lanes,
    // also those of devices that are gone for good.
    const lane = ownLane
      ? (
          await db.vaultLane(
            drivePseudonym,
            (
              await getVaultState(drivePseudonym)
            ).lanes,
          )
        ).lane
      : '';
    await beforeImport?.();

    return db.vaultImport(
      driveKey,
      keyEpoch,
      drivePseudonym,
      lane,
      fetched,
      driveSubject,
    );
  });

  warnOutOfScope(outcome, driveSubject);

  return { outcome, empty: false };
}

const fileRestoreQueues = new WeakMap<VaultCapableDb, Promise<void>>();

/**
 * {@link restoreDriveBlobs}, one drive at a time per database: several drives
 * can come back in one sign-in, and only one may hold file bytes in memory.
 */
export function restoreDriveFiles(
  args: Parameters<typeof restoreDriveBlobs>[0],
): Promise<BlobRestoreOutcome | undefined> {
  const previous = fileRestoreQueues.get(args.db) ?? Promise.resolve();
  const files = previous.then(() => restoreDriveBlobs(args));

  fileRestoreQueues.set(
    args.db,
    files.then(
      () => undefined,
      () => undefined,
    ),
  );

  return files;
}

/**
 * Log entries a scoped import left out. They belong to another drive, so
 * nothing is lost by skipping them, but a vault that holds them is odd enough
 * to want a trace.
 */
export function warnOutOfScope(
  outcome: { outOfScope?: number } | undefined,
  driveSubject: string | undefined,
): void {
  const outOfScope = outcome?.outOfScope ?? 0;

  if (outOfScope > 0) {
    console.warn(
      `[vault] restore of ${driveSubject} left out ${outOfScope} entries outside that drive`,
    );
  }
}

/**
 * Fetch the bytes of every file the restored drive references and this device
 * lacks. Run after the resources are restored, since they name the hashes.
 *
 * The vault holds files by keyed id, which says nothing about which File
 * resource a stored file belongs to. So each stored file is downloaded and
 * handed to the db, which opens it with the drive key, hashes the result with
 * plain BLAKE3 and stores it only if that hash is the `File.internalId` of a
 * wanted file, or one of its `chunks` (`vaultFiles.ts`). Nothing unverified
 * reaches the file store. A file in the vault that no wanted File names
 * (deleted since) is opened and dropped. Memory: one file's chunks in JS, or at
 * most four files of a single chunk (8 MiB each), then a copy in the db,
 * because the file store takes whole values.
 *
 * A stored file this device opened or uploaded before is known by its hash
 * (`idCache`) and is not downloaded when that hash is not wanted.
 *
 * `files` overrides which files are wanted (a snapshot restore wants the
 * snapshot's files, not the drive's current ones). `onlyReferenced` checks right
 * before storing one that the drive still references it.
 *
 * Counting: `unreadable` is stored files that did not open or did not add up;
 * `missing` is wanted files not accounted for after that. A broken stored file
 * cannot be tied to a hash, so it is counted once, as unreadable.
 *
 * Returns `undefined` when the db cannot store files.
 */
export async function restoreDriveBlobs({
  db: givenDb,
  driveSubject,
  drivePseudonym,
  driveKey,
  keyEpoch = 1,
  files,
  onlyReferenced = false,
  onProgress,
  beforeImport,
}: {
  db: VaultCapableDb;
  driveSubject: string;
  drivePseudonym: string;
  driveKey: Uint8Array;
  keyEpoch?: number;
  files?: VaultFiles;
  onlyReferenced?: boolean;
  onProgress?: (done: number, total: number) => void;
  beforeImport?: () => void | Promise<void>;
}): Promise<BlobRestoreOutcome | undefined> {
  if (
    !givenDb.vaultFileChunks ||
    !givenDb.vaultBlobPresent ||
    !givenDb.vaultBlobRestore
  ) {
    return undefined;
  }

  const db = givenDb as VaultBlobDb;

  const asked = files ?? (await driveFiles(db, driveSubject));
  const absent = await filesNotHere(db, asked);
  const outcome: BlobRestoreOutcome = {
    restored: 0,
    present: asked.size - absent.size,
    missing: 0,
    unreadable: 0,
  };

  if (absent.size === 0) return outcome;

  // The blobs that would complete the files in `absent`.
  let wanted = blobsOf(absent);

  // Which stored file is which, as far as this device knows. A restore that
  // goes on after an interruption then skips what it already brought back, and
  // a backup does not read every restored file to find out its id.
  const cache = idCache(drivePseudonym, keyEpoch);
  const known = cache.idsExcept(wanted);
  const groups = new Map<string, { chunk: number; object: VaultObject }[]>();

  for (const object of await listVaultObjects(drivePseudonym)) {
    const key = blobKeyOf(object);

    if (key && !known.has(key.id)) {
      groups.set(key.id, [
        ...(groups.get(key.id) ?? []),
        { chunk: key.chunk, object },
      ]);
    }
  }

  let done = 0;
  let unsaved = 0;

  const restoreGroup = async (id: string, parts: BlobGroup) => {
    await beforeImport?.();
    if (wanted.size === 0) return;

    onProgress?.(done++, groups.size);
    parts.sort((a, b) => a.chunk - b.chunk);

    // Chunks run 0.. without a gap, or the file is short.
    if (!parts.every((part, n) => part.chunk === n)) {
      outcome.unreadable++;

      return;
    }

    try {
      const bodies = await downloadVaultObjects(
        drivePseudonym,
        parts.map(part => part.object),
        async response => new Uint8Array(await response.arrayBuffer()),
      );
      await beforeImport?.();

      const result = await db.vaultBlobRestore(driveKey, keyEpoch, id, bodies, [
        ...wanted,
      ]);

      const hash = result.hash?.toLowerCase();

      if (hash) {
        cache.set(hash, { blobId: id, chunks: parts });
        unsaved++;
      }

      if (result.status === 'restored') {
        if (hash) outcome.restored += blobArrived(absent, hash);
        wanted = blobsOf(absent);
      } else if (result.status === 'unreadable') {
        outcome.unreadable++;
      }
    } catch (error) {
      // Losing the session or the network says nothing about this file.
      if (
        error instanceof VaultSessionEndedError ||
        error instanceof TypeError
      ) {
        throw error;
      }

      outcome.unreadable++;
    }
  };

  try {
    for (const batch of batchBlobGroups(groups, wanted.size)) {
      // Reads the whole drive, so once per batch.
      if (onlyReferenced) {
        const referenced = await driveFiles(db, driveSubject);

        for (const file of absent.keys()) {
          if (!referenced.has(file)) absent.delete(file);
        }

        wanted = blobsOf(absent);
      }

      if (wanted.size === 0) break;

      // Settled, not `all`: none may still be storing after this returns.
      const results = await Promise.allSettled(
        batch.map(([id, parts]) => restoreGroup(id, parts)),
      );
      const lost = results.find(result => result.status === 'rejected');
      if (lost) throw lost.reason;

      if (unsaved >= 32) {
        cache.save();
        unsaved = 0;
      }
    }
  } finally {
    if (unsaved > 0) cache.save();
  }

  onProgress?.(groups.size, groups.size);
  // Several unreadable blobs can be chunks of one file.
  outcome.unreadable = Math.min(outcome.unreadable, absent.size);
  outcome.missing = absent.size - outcome.unreadable;

  return outcome;
}

type BlobGroup = { chunk: number; object: VaultObject }[];

/** Files of one chunk go four at a time; a larger one goes alone. */
const SMALL_BLOB_BATCH = 4;

function batchBlobGroups(
  groups: Map<string, BlobGroup>,
  wanted: number,
): [id: string, parts: BlobGroup][][] {
  // No more at once than are wanted, or one missing file costs four downloads.
  const size = Math.min(SMALL_BLOB_BATCH, wanted);
  const batches: [string, BlobGroup][][] = [];
  let small: [string, BlobGroup][] = [];

  for (const group of groups) {
    if (group[1].length > 1) {
      batches.push([group]);
      continue;
    }

    if (small.length === 0) batches.push(small);
    small.push(group);
    if (small.length === size) small = [];
  }

  return batches;
}

/** The part of a wasm `ClientDb` needed to read one snapshot. */
export type ScratchVaultDb = {
  vaultImport: VaultCapableDb['vaultImport'];
  allSubjects(): string[] | Promise<string[]>;
  getLoroSnapshot(
    subject: string,
  ): Uint8Array | null | Promise<Uint8Array | null>;
  /** The plugin Releases the drive pins, JSON by id. */
  vaultReleases?(driveSubject: string): Promise<Map<string, string>>;
  free?(): void;
};

/** The scratch store is thrown away, and with it what it records per lane. */
const SCRATCH_LANE = 'scratch';

/**
 * Every resource of one snapshot as it was then: subject → Loro snapshot bytes.
 *
 * A snapshot id is the id of a checkpoint record, listed by the usage route and
 * also carried by `state.checkpoints[].id`. That record names the checkpoint
 * object (`checkpoint_object_id`, key `.../checkpoints/ckpt-N.loro`). A
 * checkpoint holds every resource's whole oplog at that moment, so the object
 * alone is the exact state; the change packs around it are newer or older
 * history and are deliberately not read. It is opened in a scratch store, never
 * in the live one, because importing only merges and the newer edits would stay.
 */
export async function readVaultSnapshot({
  driveSubject,
  drivePseudonym,
  snapshotId,
  driveKey,
  keyEpoch,
  openScratchDb,
  onProgress,
}: {
  driveSubject: string;
  drivePseudonym: string;
  snapshotId: string;
  driveKey: Uint8Array;
  keyEpoch: number;
  openScratchDb: () => Promise<ScratchVaultDb>;
  onProgress?: (done: number, total: number) => void;
}): Promise<{
  state: Map<string, Uint8Array>;
  /**
   * What the snapshot holds but its own data places in another drive, such as
   * a document whose `drive` was never updated after a move. Not in `state`.
   */
  leftOut: Set<string>;
  /** The plugin Releases its Installations pinned then, JSON by id. */
  releases: Map<string, string>;
  sealed: SealedObject[];
}> {
  const vaultState = await getVaultState(drivePseudonym);
  const checkpoint = vaultState.checkpoints.find(c => c.id === snapshotId);

  if (!checkpoint) {
    throw new Error('This snapshot is no longer stored. Choose another one.');
  }

  const listed = await listVaultObjects(drivePseudonym);
  const object = listed.find(
    o => o.object_id === checkpoint.checkpoint_object_id,
  );

  if (!object) {
    throw new Error('This snapshot is no longer stored. Choose another one.');
  }

  // A checkpoint larger than one object comes with its parts.
  const objects = [
    ...listed.filter(
      o =>
        o.object_key !== object.object_key &&
        vaultObjectHead(o.object_key) === object.object_key,
    ),
    object,
  ];
  const bodies = await downloadVaultObjects(
    drivePseudonym,
    objects,
    async response => new Uint8Array(await response.arrayBuffer()),
    onProgress,
  );
  const sealed = objects.map((o, i) => ({
    objectKey: o.object_key,
    sealed: bodies[i],
  }));

  const read = async (scope?: string) => {
    const scratch = await openScratchDb();

    try {
      // A fresh store already holds the built-in vocabulary; only what the
      // checkpoint adds is the drive.
      const builtIn = new Set(await scratch.allSubjects());
      const summary = await scratch.vaultImport(
        driveKey,
        keyEpoch,
        drivePseudonym,
        SCRATCH_LANE,
        sealed,
        scope,
      );

      if (summary.packsRead !== 1 || summary.objectsUnreadable > 0) {
        throw new Error('This snapshot could not be opened.');
      }

      const state = new Map<string, Uint8Array>();

      for (const subject of await scratch.allSubjects()) {
        if (builtIn.has(subject)) continue;

        const bytes = await scratch.getLoroSnapshot(subject);

        if (bytes) state.set(subject, bytes);
      }

      return {
        state,
        outOfScope: summary.outOfScope,
        releases:
          (await scratch.vaultReleases?.(driveSubject)) ??
          new Map<string, string>(),
      };
    } finally {
      scratch.free?.();
    }
  };

  const { state, outOfScope, releases } = await read(driveSubject);
  // The import only counts what it leaves out. Read again without the scope to
  // learn which those are, so a rollback does not take them for new items.
  const leftOut = outOfScope
    ? [...(await read()).state.keys()].filter(subject => !state.has(subject))
    : [];

  return { state, leftOut: new Set(leftOut), releases, sealed };
}

/**
 * The key-management half of the client.
 *
 * Kept separate from the transport above because it is where the "no second
 * secret" promise is actually kept: a drive key is generated once, wrapped
 * under the agent secret, and handed to the control plane as ciphertext. From
 * then on any device that can sign in as this account can get it back.
 */
export type VaultKeyOps = {
  /**
   * A throw-away in-memory store, to read a snapshot without touching the
   * drive on this device. Absent where the wasm bundle is not loaded.
   */
  openScratchDb?: () => Promise<ScratchVaultDb>;
  vaultGenerateKey(): Uint8Array;
  vaultWrapKey(driveKey: Uint8Array, agentSecret: Uint8Array): string;
  vaultUnwrapKey(envelope: string, agentSecret: Uint8Array): Uint8Array;
  /** Seal plugin Releases for `vaultImport`; see `vaultReleases.ts`. */
  vaultSealReleases?(
    key: Uint8Array,
    keyEpoch: number,
    releases: Map<string, string>,
  ): Uint8Array;
};

/**
 * Turn Cloud Vault on for a drive and make sure its key is recoverable.
 *
 * Enrolls, then generates and stores a wrapped key — but only if the drive does
 * not already have one. Re-running on a drive that is already set up returns
 * the existing key rather than minting a new one: a second key would leave
 * every object written under the first permanently unreadable, which is the
 * worst thing this module could do.
 */
export async function setUpVaultForDrive({
  keys,
  driveSubject,
  agentSubject,
  agentSecret,
  metadata,
  signal,
  explicit,
}: {
  /** Only a click on "Turn on" can re-enable a previously deleted vault. */
  explicit?: true;
  signal?: AbortSignal;
  metadata?: { name?: string; emoji?: string };
  keys: VaultKeyOps;
  driveSubject: string;
  agentSubject: string;
  agentSecret: Uint8Array;
}): Promise<{ enrollment: VaultEnrollment } & DriveKeyHandle> {
  signal?.throwIfAborted();
  const enrollment = await enrollVault(
    driveSubject,
    agentSubject,
    metadata,
    signal,
    explicit,
  );
  const existing = await getVaultKeyEnvelopeRecord(
    enrollment.drive_pseudonym,
    signal,
  );

  signal?.throwIfAborted();

  if (existing) {
    return {
      enrollment,
      driveKey: keys.vaultUnwrapKey(existing.envelope, agentSecret),
      keyEpoch: existing.keyEpoch,
    };
  }

  const driveKey = keys.vaultGenerateKey();

  try {
    // Stored before anything is backed up. A key that exists only in memory
    // when the first upload happens would leave objects nobody can open if the
    // tab closed in between.
    await putVaultKeyEnvelope(
      enrollment.drive_pseudonym,
      keys.vaultWrapKey(driveKey, agentSecret),
      { signal },
    );
  } catch {
    signal?.throwIfAborted();
    // Create-only, so this means another client won the race and stored its
    // own key between our read and our write. Theirs is authoritative: adopting
    // it is the only outcome where both clients can read each other's backups.
    // Ours has sealed nothing yet, so discarding it costs nothing.
    const winner = await getVaultKeyEnvelopeRecord(
      enrollment.drive_pseudonym,
      signal,
    );

    if (!winner) throw new Error('Could not store or recover a vault key.');

    return {
      enrollment,
      driveKey: keys.vaultUnwrapKey(winner.envelope, agentSecret),
      keyEpoch: winner.keyEpoch,
    };
  }

  return { enrollment, driveKey, keyEpoch: enrollment.key_epoch ?? 1 };
}

/**
 * Recover a drive's key on a device that has none.
 *
 * This is the step that makes "clear site data, sign in, restore" work: the
 * envelope comes from the control plane, the agent secret comes from signing
 * in, and neither alone is enough.
 */
export async function recoverDriveKey({
  keys,
  drivePseudonym,
  agentSecret,
}: {
  keys: VaultKeyOps;
  drivePseudonym: string;
  agentSecret: Uint8Array;
}): Promise<DriveKeyHandle> {
  const record = await getVaultKeyEnvelopeRecord(drivePseudonym);

  if (!record) {
    throw new Error(
      'This drive has no stored vault key, so its backups cannot be decrypted.',
    );
  }

  return {
    driveKey: keys.vaultUnwrapKey(record.envelope, agentSecret),
    keyEpoch: record.keyEpoch,
  };
}

/**
 * Run `work` as the only Cloud Vault writer for this drive on this origin.
 *
 * Every tab runs its own scheduler, and two tabs that read the same lane
 * state would export the same segment number and park their lane state under
 * the same key: whichever upload lands last wins, and an edit can end up in no
 * object while the cursor says it shipped. A Web Lock spans tabs and workers
 * of the origin, which is exactly the set that shares the local database. The
 * second caller waits and then reads the vault's state afresh.
 *
 * Where the Web Locks API is missing (an old WebView, a test runner) the work
 * runs unguarded, as it did before; the in-flight map below still keeps one
 * pass per drive inside this tab.
 *
 * The lock is held for as long as `work` runs, so everything `work` waits on
 * must end by itself: every request under it has a deadline (`withDeadline`,
 * the stall timeout on downloads). A request that hangs fails its pass with a
 * {@link VaultTimeoutError}, which releases the lock for the next caller.
 */
export async function withVaultLock<T>(
  drivePseudonym: string,
  signal: AbortSignal | undefined,
  work: (hold: VaultLockHold) => Promise<T>,
  /** A hold the caller already has: `work` runs inside it. */
  within?: VaultLockHold,
): Promise<T> {
  if (within?.held && within.drivePseudonym === drivePseudonym) {
    return work(within);
  }

  const hold: VaultLockHold = { drivePseudonym, held: true };
  const run = () =>
    work(hold).finally(() => {
      hold.held = false;
    });
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;

  // No lock to take: the work runs, but its hold proves nothing, so a backup
  // under it reads the vault's state itself and joins a pass in flight.
  if (!locks?.request) return work({ drivePseudonym, held: false });

  return (await locks.request(
    /* @wc-ignore */ `atomic-cloud-vault:${drivePseudonym}`,
    signal ? { signal } : {},
    run,
  )) as T;
}

/**
 * Proof that the caller is inside {@link withVaultLock} for a drive. Passing
 * it on lets one hold span a pull and the backup that follows, so the backup
 * may use the vault state the pull read: nobody else wrote in between.
 */
export type VaultLockHold = { readonly drivePseudonym: string; held: boolean };

/** What a pull did. `partial`: something another device wrote is still missing. */
export type PullOutcome = {
  status: 'up-to-date' | 'pulled' | 'partial';
  /** Objects downloaded. */
  objects: number;
  changedSubjects: string[];
  removedSubjects: string[];
  /** See {@link RestoreOutcome.replacedSubjects}. */
  replacedSubjects: string[];
  /**
   * The vault state this pull read, when it downloaded nothing and so
   * returned at once. A backup that runs under the same lock hold takes it
   * instead of asking again; see {@link runVaultBackup}.
   */
  state?: VaultDriveState;
};

/** Objects per `vaultImport` call, so a long catch-up is not held in memory whole. */
const PULL_IMPORT_BATCH = 16;

const PULL_RETRY_MIN_MS = 60_000;
const PULL_RETRY_MAX_MS = 5 * PULL_RETRY_MIN_MS;

type PullBackoff = { state: string; delay: number; retryAt: number };

/**
 * Pace retries for history that could not be applied. Storage repairs and
 * new local dependencies can make that same history usable without changing
 * the server's lane heads. Backoff belongs to one database and device lane.
 */
let stuckPulls = new WeakMap<VaultCapableDb, Map<string, PullBackoff>>();

/** Only in tests. */
export function forgetStuckPulls(): void {
  stuckPulls = new WeakMap();
}

function isRetryablePullDownload(error: unknown): boolean {
  if (error instanceof VaultTimeoutError || error instanceof TypeError)
    return true;
  if (!(error instanceof VaultRequestError)) return false;

  return [404, 408, 410, 429].includes(error.status) || error.status >= 500;
}

/**
 * Catch up with what other devices backed up, on a device that already holds
 * the drive.
 *
 * One request (`GET /state`) answers the usual case: no other lane moved and
 * no checkpoint was published that this device does not hold, so there is
 * nothing to list or download. Otherwise the objects are listed and
 * `plan_pull` (Rust, shared by every host) names the ones to fetch: segments
 * above this device's download cursor, from lanes other than its own, and the
 * newest checkpoint when this device neither applied nor wrote it. A
 * checkpoint pass writes no segment, so edits its writer had not shipped yet
 * are in that checkpoint only; it is as large as the drive and is fetched
 * once. The import is the restore's own (`vaultImport`).
 *
 * File bytes are not fetched here: finding one file still means scanning the
 * stored files (`restoreDriveBlobs`), which a pull must not do every time. The
 * desktop app does that apart from the pull (`fetchMissingFiles`).
 */
export function pullDrive(args: {
  db: VaultCapableDb;
  /**
   * The drive being pulled. The import leaves out entries and deletions
   * outside it, as a restore does (`import_vault_objects_into`).
   */
  driveSubject: string;
  drivePseudonym: string;
  driveKey: Uint8Array;
  /** The epoch `driveKey` was unwrapped at; see {@link runVaultBackup}. */
  driveKeyEpoch?: number;
  refreshDriveKey?: () => Promise<DriveKeyHandle>;
  /** Revalidate the account before anything is written to this device. */
  beforeImport?: () => void | Promise<void>;
  signal?: AbortSignal;
  /** The caller's hold on this drive's lock; the pull then runs inside it. */
  lock?: VaultLockHold;
}): Promise<PullOutcome> {
  return withVaultLock(
    args.drivePseudonym,
    args.signal,
    () =>
      pullDriveLocked({
        ...args,
        beforeImport: withinDeadline(args.beforeImport, args.signal),
      }),
    args.lock,
  );
}

async function pullDriveLocked({
  db,
  driveSubject,
  drivePseudonym,
  driveKey,
  driveKeyEpoch = 1,
  refreshDriveKey,
  beforeImport,
  signal,
}: Parameters<typeof pullDrive>[0]): Promise<PullOutcome> {
  const outcome: PullOutcome = {
    status: 'up-to-date',
    objects: 0,
    changedSubjects: [],
    removedSubjects: [],
    replacedSubjects: [],
  };

  signal?.throwIfAborted();
  const state = await getVaultState(drivePseudonym, signal);
  signal?.throwIfAborted();

  // Before the listing is read: an import can put this database ahead of
  // these heads.
  const { lane } = await db.vaultLane(drivePseudonym, state.lanes);
  const published = nextCheckpointFor(state) - 1;
  const unsuperseded = state.unsuperseded_checkpoints ?? [];
  const idle = await db.vaultPullPlan(
    drivePseudonym,
    lane,
    state.lanes,
    [],
    published,
    unsuperseded,
  );

  const pullId = JSON.stringify([drivePseudonym, lane]);
  const backoffs = stuckPulls.get(db);

  if (!idle.behind) {
    backoffs?.delete(pullId);

    return { ...outcome, state };
  }

  // As in a backup pass, the key must belong to the epoch read from the vault.
  const currentEpoch = state.enrollment.key_epoch ?? 1;
  const seen = JSON.stringify([
    Object.entries(state.lanes).sort(),
    published,
    currentEpoch,
    driveKeyEpoch,
  ]);
  const backoff = backoffs?.get(pullId);

  if (backoff?.state === seen && Date.now() < backoff.retryAt) {
    return { ...outcome, status: 'partial', state };
  }

  let keyEpoch = driveKeyEpoch;

  if (keyEpoch !== currentEpoch) {
    if (!refreshDriveKey) {
      throw new Error(
        /* @wc-ignore */ `This drive was re-keyed (epoch ${currentEpoch}, key in hand is epoch ${keyEpoch}); fetch the current key envelope before pulling.`,
      );
    }

    ({ driveKey, keyEpoch } = await refreshDriveKey());

    if (keyEpoch !== currentEpoch) {
      throw new Error(
        /* @wc-ignore */ `The stored key envelope wraps epoch ${keyEpoch} but the drive is at epoch ${currentEpoch}; download cannot continue safely.`,
      );
    }
  }

  const listed = (await listVaultObjects(drivePseudonym, signal)).filter(
    o => o.kind !== 'blob',
  );
  const byKey = new Map(listed.map(o => [o.object_key, o]));
  const keys = listed.map(o => o.object_key);
  const changed = new Set<string>();
  const removed = new Set<string>();
  const replaced = new Set<string>();
  let unreadable = 0;
  let previous: string | undefined;
  let interrupted = false;

  const importObjects = async (objects: VaultObject[]) => {
    signal?.throwIfAborted();
    let bodies: Uint8Array[];

    try {
      bodies = await downloadVaultObjects(
        drivePseudonym,
        objects,
        async response => new Uint8Array(await response.arrayBuffer()),
        undefined,
        undefined,
        signal,
      );
    } catch (error) {
      // A later transport failure cannot roll back a completed batch. Report
      // its changes so the caller can refresh the live rows before the next
      // pull, whose cursor will already be past that batch.
      if (
        signal?.aborted ||
        outcome.objects === 0 ||
        !isRetryablePullDownload(error)
      ) {
        throw error;
      }

      await beforeImport?.();
      signal?.throwIfAborted();

      return false;
    }

    signal?.throwIfAborted();
    await beforeImport?.();
    signal?.throwIfAborted();
    const result = await db.vaultImport(
      driveKey,
      keyEpoch,
      drivePseudonym,
      lane,
      objects.map((object, i) => ({
        objectKey: object.object_key,
        sealed: bodies[i],
      })),
      driveSubject,
    );
    signal?.throwIfAborted();

    warnOutOfScope(result, driveSubject);
    outcome.objects += objects.length;
    unreadable += result.objectsUnreadable;

    for (const subject of result.removedSubjects ?? []) {
      changed.delete(subject);
      replaced.delete(subject);
      removed.add(subject);
    }

    for (const subject of result.changedSubjects ?? []) {
      // Deleted by an earlier batch and stored again by this one: a copy in
      // memory is the deleted resource, as for a replacement.
      if (removed.delete(subject)) replaced.add(subject);
      changed.add(subject);
    }

    for (const subject of result.replacedSubjects ?? []) {
      replaced.add(subject);
    }

    return true;
  };

  // Each round either imports something new or is the last. A round that
  // left updates waiting is planned again: what they waited on may have come
  // in with a later object. Only when the plan stops changing is the pull
  // called partial.
  rounds: for (let round = 0; round < 8; round++) {
    const plan = await db.vaultPullPlan(
      drivePseudonym,
      lane,
      state.lanes,
      keys,
      published,
      unsuperseded,
    );
    const wanted = plan.objects.join('\n');

    if (plan.objects.length === 0) {
      // Behind, and nothing listed would help: say so, do not call it synced.
      if (plan.behind) unreadable = Math.max(unreadable, 1);
      else unreadable = 0;
      break;
    }

    if (wanted === previous) break;

    previous = wanted;
    unreadable = 0;
    const objects = plan.objects.map(key => {
      const object = byKey.get(key);

      if (!object)
        throw new Error(/* @wc-ignore */ `Vault object ${key} is not listed`);

      return object;
    });

    // A checkpoint determines the replay order for everything in its plan.
    // A head is imported with its parts, never apart from them.
    const batches = plan.anchor
      ? [objects]
      : batchVaultObjects(objects, PULL_IMPORT_BATCH);

    for (const batch of batches) {
      if (!(await importObjects(batch))) {
        interrupted = true;
        break rounds;
      }
    }

    if (unreadable === 0) break;
  }

  outcome.changedSubjects = [...changed];
  outcome.removedSubjects = [...removed];
  outcome.replacedSubjects = [...replaced];

  if (interrupted) {
    outcome.status = 'partial';
  } else if (unreadable > 0) {
    const delay =
      backoff?.state === seen
        ? Math.min(backoff.delay * 2, PULL_RETRY_MAX_MS)
        : PULL_RETRY_MIN_MS;
    const attempts = backoffs ?? new Map<string, PullBackoff>();
    attempts.set(pullId, { state: seen, delay, retryAt: Date.now() + delay });
    if (!backoffs) stuckPulls.set(db, attempts);
    outcome.status = 'partial';
  } else {
    backoffs?.delete(pullId);
    outcome.status = 'pulled';
  }

  return outcome;
}

/**
 * Run one backup pass for a drive.
 *
 * The database says which segment to write, given the lanes the server
 * reports: it never continues a lane that somebody else wrote.
 *
 * **Single-flight per drive.** Two passes running at once would both read the
 * same "next" segment and race to write it, and the loser's history would be
 * silently overwritten. Concurrent callers share the in-flight promise instead
 * of starting a second pass.
 *
 * That guard is per JavaScript context. Every tab runs its own scheduler, so
 * across tabs the pass also holds a Web Lock ({@link withVaultLock}) and reads
 * the vault's state only once it has it.
 */
const inFlight = new Map<string, Promise<BackupOutcome>>();

/** Per pass in flight: whether the vault held no history when it started. */
const nothingStored = new Map<string, boolean>();

export function runVaultBackup(args: {
  /** Revalidate the account after encryption or storage I/O. */
  beforeNetworkWrite?: () => Promise<void>;
  /** See {@link backupDrive}. */
  beforeExport?: (signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
  db: VaultCapableDb;
  driveSubject: string;
  drivePseudonym: string;
  driveKey: Uint8Array;
  /**
   * The epoch `driveKey` was unwrapped at. Read as 1 when absent: a drive
   * that was never re-keyed has only ever had epoch 1.
   */
  driveKeyEpoch?: number;
  /**
   * Fetch and unwrap the drive's current envelope. Called when the drive
   * reports an epoch other than `driveKeyEpoch`, which means someone re-keyed
   * since this key was obtained. Without it a re-keyed drive cannot be backed
   * up from here: sealing with the old key while declaring the new epoch
   * would pass the server's check and produce objects the new key cannot
   * read, which is the exact hole the epoch exists to close.
   */
  refreshDriveKey?: () => Promise<DriveKeyHandle>;
  /** Force this pass to be a full checkpoint. See {@link backupDrive}. */
  forceCheckpoint?: boolean;
  /** Make that checkpoint keep only the current state. See {@link backupDrive}. */
  currentStateOnly?: boolean;
  /** The caller's hold on this drive's lock; the pass then runs inside it. */
  lock?: VaultLockHold;
  /**
   * The vault state a pull read under `lock` (see {@link PullOutcome}). Saves
   * this pass its own `GET /state`. Ignored without `lock`: only the hold
   * guarantees no other tab wrote this lane's next segment since it was read.
   */
  state?: VaultDriveState;
}): Promise<BackupOutcome> {
  const existing = inFlight.get(args.drivePseudonym);
  const holdsLock =
    !!args.lock?.held && args.lock.drivePseudonym === args.drivePseudonym;

  // A pass that already holds the lock cannot wait for one that is queued
  // behind that same lock. It runs now; the queued one runs after it and
  // reads the vault's state afresh.
  if (existing && !holdsLock) {
    if (!args.forceCheckpoint) return existing;

    // Joining a pass that is only a delta would hand back something other
    // than the checkpoint that was asked for. Wait for it, then run our own.
    return existing.then(
      () => runVaultBackup(args),
      () => runVaultBackup(args),
    );
  }

  const locked = async () => {
    const { db } = args;
    args.signal?.throwIfAborted();
    const beforeNetworkWrite = withinDeadline(
      args.beforeNetworkWrite,
      args.signal,
    );
    await beforeNetworkWrite?.();
    // Read inside the lock: another tab may have written this lane's next
    // segment while this pass waited.
    const state =
      (holdsLock && args.state) ||
      (await getVaultState(args.drivePseudonym, args.signal));
    args.signal?.throwIfAborted();

    nothingStored.set(args.drivePseudonym, state.confirmed_objects === 0);

    // A suspended vault refuses uploads; asking anyway would just produce an
    // error per tick and bury anything else in the log.
    if (state.enrollment.status !== 'active') {
      return { status: 'nothing-to-do' } as BackupOutcome;
    }

    // The epoch comes from the state just read, never from the caller. The
    // key has to match it: a long-lived caller holding the key it started
    // with is exactly the client that would keep sealing under a key someone
    // was just removed from.
    const currentEpoch = state.enrollment.key_epoch ?? 1;
    let { driveKey } = args;
    let heldEpoch = args.driveKeyEpoch ?? 1;

    if (heldEpoch !== currentEpoch) {
      if (!args.refreshDriveKey) {
        throw new Error(
          `This drive was re-keyed (epoch ${currentEpoch}, key in hand is epoch ${heldEpoch}); fetch the current key envelope before backing up.`,
        );
      }

      ({ driveKey, keyEpoch: heldEpoch } = await args.refreshDriveKey());

      if (heldEpoch !== currentEpoch) {
        throw new Error(
          `The stored key envelope wraps epoch ${heldEpoch} but the drive is at epoch ${currentEpoch}; the re-key did not finish, so nothing can be sealed safely.`,
        );
      }
    }

    const pass = async (
      lanes: Record<string, number>,
    ): Promise<BackupOutcome> => {
      const own = await db.vaultLane(args.drivePseudonym, lanes);

      return backupDrive({
        ...args,
        beforeNetworkWrite,
        driveKey,
        keyEpoch: currentEpoch,
        devicePubkey: own.lane,
        segment: own.segment + 1,
        checkpointN: nextCheckpointFor(state),
        driveHasCheckpoint: state.checkpoints.length > 0,
        // What the vault held when this pass started. A checkpoint records it
        // so a restore can tell which segments predate the anchor and must be
        // replayed before it.
        observedLanes: lanes,
        // Present only on a control plane that takes objects in parts.
        maxObjectParts: state.max_object_parts,
      });
    };

    const outcome = await pass(state.lanes).catch(error => {
      if (!(error instanceof VaultLaneTakenError)) throw error;

      // With that number as its head the database takes a new lane, where
      // nobody else writes.
      return pass({ ...state.lanes, [error.lane]: error.segment });
    });

    // The pass sealed what there was and the vault took it.
    setVaultBackupProblem(args.driveSubject, undefined);

    return outcome;
  };

  const pass = withVaultLock(
    args.drivePseudonym,
    args.signal,
    locked,
    args.lock,
  )
    .catch(error => {
      if (error instanceof VaultObjectTooLargeError) {
        setVaultBackupProblem(args.driveSubject, {
          kind: 'too-large',
          bytes: error.bytes,
          limitBytes: error.limitBytes,
          nothingStored: nothingStored.get(args.drivePseudonym) ?? false,
        });
      }

      throw error;
    })
    .finally(() => {
      nothingStored.delete(args.drivePseudonym);

      if (inFlight.get(args.drivePseudonym) === pass) {
        inFlight.delete(args.drivePseudonym);
      }
    });

  if (!existing) inFlight.set(args.drivePseudonym, pass);

  return pass;
}
