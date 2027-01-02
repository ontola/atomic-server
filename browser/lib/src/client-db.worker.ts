/**
 * Web Worker that hosts the WASM ClientDb.
 * Communicates with the main thread via typed postMessage.
 *
 * The WASM module URL is passed as the first message after creation.
 */

import { openClientDb, isStorageBlockedDbError } from './client-db-open.js';
import type { LocalSearchAnswer } from './search.js';
import { wasmBinaryUrl } from './wasm-url.js';
import { shellSigner, type ClientDbShellRun } from './shell-signer.js';
import type {
  ClientDbCsvExport,
  ClientDbOutboxWrite,
  ClientDbQueryOpts,
  ClientDbQueryResult,
} from './client-db.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type WasmModule = any;

let db: WasmModule | null = null;
let initPromise: Promise<ClientDbInitTimings> | null = null;

/** The longest panic message passed to the page. */
const MAX_PANIC_LENGTH = 2000;

/** The message of the panic that trapped this worker's WASM, if any. */
let lastPanic: string | undefined;

/**
 * The WASM panic hook calls this with the panic's message (`report_panic` in
 * `wasm/src/lib.rs`) just before the module aborts. Its own console line stays
 * in this worker, where the page's error reporting never sees it, and the trap
 * that follows says only `unreachable executed`. So the message is passed to
 * the page, which names it in the crash it reports.
 */
(globalThis as Record<string, unknown>).__atomicWasmPanic = (
  message: unknown,
) => {
  lastPanic = String(message).slice(0, MAX_PANIC_LENGTH);
  self.postMessage({ type: 'wasm-panic', message: lastPanic });
};

type Rows = Array<{ jsonAd: string | null; snapshot: Uint8Array | null }>;

export interface VaultExportResult {
  objectKey: string;
  sealed: Uint8Array;
  kind: 'pack' | 'checkpoint';
  resources: number;
  unchanged: number;
  tombstones: number;
  coverage: Record<string, number>;
  /** Checkpoints only: earlier checkpoint numbers this one provably contains. */
  contains?: number[];
  /**
   * The parts an object too large for one was cut into, in order; `sealed`
   * is then its small head. Fetch each with `vaultExportPart` and upload
   * every part before the head. Absent or empty for a whole object.
   */
  parts?: { objectKey: string; sealedLength: number }[];
  /** Every sealed byte, head and parts. */
  bytes?: number;
  /** More parts than allowed: nothing was sealed and the lane did not move. */
  tooLarge?: boolean;
  /**
   * The most this export stores in parts: the lower of the control plane's
   * parts and this client's (8 of 32 MiB in a browser). Absent when objects
   * are not cut.
   */
  maxBytes?: number;
}

/** How a local file would be uploaded; see `vaultBlobOpen` in `wasm/`. */
export interface VaultBlobPlan {
  /** `missing` also covers bytes that do not match their hash. */
  status: 'ready' | 'missing' | 'tooLarge';
  size: number;
  /** The file's id in this vault (keyed BLAKE3 hex); empty unless `ready`. */
  blobId: string;
  /** `length` is plaintext, `sealedLength` what is uploaded and charged. */
  chunks: {
    index: number;
    offset: number;
    length: number;
    sealedLength: number;
  }[];
}

export interface VaultBlobRestoreResult {
  status: 'restored' | 'unreferenced' | 'unreadable';
  /** Plain BLAKE3 hex of the stored file, when `restored`. */
  hash?: string | null;
}

export interface VaultImportSummary {
  packsRead: number;
  resourcesRestored: number;
  tombstonesApplied: number;
  objectsSkipped: number;
  objectsUnreadable: number;
  /**
   * Entries and deletions left out because they belong to another drive than
   * the one restored. Only counted when a drive subject was passed.
   */
  outOfScope?: number;
  /**
   * Subjects the import wrote to. It writes the database directly, so a store
   * that holds one in memory merges it (`Store.mergeFromLocalDatabase`).
   */
  changedSubjects?: string[];
  /** Subjects the import deleted. */
  removedSubjects?: string[];
}

/** What a Cloud Vault pull downloads; see `plan_pull` in `lib/src/vault/sync.rs`. */
export interface VaultPullPlan {
  /** Another device backed up segments this one has not imported. */
  behind: boolean;
  /** Object keys to download and pass to `vaultImport`. */
  objects: string[];
  /** The checkpoint among them, when the pull needs one. */
  anchor?: string | null;
}

/** The lane this database writes in one vault; see `lib/src/vault/lane.rs`. */
export interface VaultLane {
  lane: string;
  /** The last segment of it that is recorded as stored, 0 for a new lane. */
  segment: number;
}

/** What `init` is asked to open, and with what. */
export interface ClientDbInitRequest {
  wasmUrl: string;
  /** The binary behind `wasmUrl`, compiled by the page ahead of time. */
  wasmModule?: WebAssembly.Module;
  baseUrl?: string;
  /** OPFS file name of the database; the WASM side defaults to the
   *  legacy shared `atomic_data.redb` when omitted. */
  dbName?: string;
  /** Encryption key for the database file. */
  dbKey?: Uint8Array;
  /** Migrate the legacy shared DB into `dbName` before opening. */
  migrateLegacy?: boolean;
  /** Allow discarding an undecryptable `dbName`; see `client-db-open.ts`. */
  discardUndecryptable?: boolean;
  /** Unhosted drives: no server hosts them (`Store.registerUnhostedDrive`).
   *  Chat messages are moved into chat log pages for these alone; a drive a
   *  server hosts gets its pages from the server. */
  unhostedDrives?: string[];
}

/**
 * For each item of a batch why it was not stored, or null when it was. Only
 * given when the sender asked for it with `perItem`: a tab from before it
 * exists would take the answer for a success, so there the batch fails.
 */
export type BatchErrors = (string | null)[];

/**
 * THE method list of the worker RPC. Each entry is `[request fields, result]`.
 * Everything else derives from it: the `WorkerRequest` wire union, the worker's
 * handler table (`handlers`, which must cover every key), and the typed
 * `call()` the `ClientDbWorker` proxy sends through. Add a method here, add its
 * handler below, and the proxy can call it. A handler that writes sets `dirty`
 * (or calls `flushNow()`), or a reload rolls its writes back.
 */
export interface ClientDbRpc {
  init: [ClientDbInitRequest, ClientDbInitTimings];
  getResource: [{ subject: string }, string | null];
  getResourceWithSnapshot: [{ subject: string }, Rows[number] | null];
  getResourcesWithSnapshots: [{ subjects: string[] }, Rows | null];
  putResource: [{ jsonAd: string }, void];
  putResources: [{ jsonAds: string[] }, void];
  /** Row, index entries and Loro snapshot in one transaction, plus outbox rows
   *  made durable by the same flush, so a crash keeps both or neither. */
  putResourceWithSnapshot: [
    { jsonAd: string; snapshot?: Uint8Array; outbox?: ClientDbOutboxWrite },
    void,
  ];
  /** Written in one transaction and made durable by one flush. */
  putResourcesWithSnapshots: [
    { items: RpcReq<'putResourceWithSnapshot'>[]; perItem?: boolean },
    BatchErrors,
  ];
  /** A resource written from its Loro snapshot alone: the WASM side derives the
   *  row and the indexes from the doc, in one transaction, and the outbox rows
   *  and the flush are as for `putResourceWithSnapshot`. `lastCommit` is the
   *  one value no doc holds. A snapshot that lacks ops the stored document
   *  holds is merged into it, unless `replace` says it takes its place. */
  putLoroSnapshot: [
    {
      subject: string;
      snapshot: Uint8Array;
      lastCommit?: string;
      outbox?: ClientDbOutboxWrite;
      replace?: boolean;
    },
    void,
  ];
  /** Written in one transaction and made durable by one flush. */
  putLoroSnapshots: [
    { items: RpcReq<'putLoroSnapshot'>[]; perItem?: boolean },
    BatchErrors,
  ];
  outboxEntries: [{ agent: string }, string[] | null];
  outboxWrite: [{ durable: boolean } & ClientDbOutboxWrite, void];
  applyCommit: [{ commitJsonAd: string }, void];
  applyPeerCommit: [{ commitJsonAd: string }, void];
  removeResource: [{ subject: string; destroyedAt?: number }, void];
  query: [ClientDbQueryOpts, ClientDbQueryResult];
  search: [
    {
      query: string;
      limit?: number;
      parents?: string | string[];
      filters?: Record<string, string | number | string[]>;
      includeTrashed?: boolean;
      withStatus?: boolean;
    },
    LocalSearchAnswer,
  ];
  allSubjects: [object, string[]];
  populate: [object, void];
  flush: [object, void];
  /** Flush, close the database file and end this worker. */
  release: [object, void];
  exportAllResources: [object, string];
  importAllResources: [{ jsonArray: string }, number];
  getLoroSnapshot: [{ subject: string }, Uint8Array | null];
  historyAttribution: [{ subject: string }, unknown];
  exportCsv: [
    { subject: string; displayRefsAsName: boolean },
    ClientDbCsvExport,
  ];
  envelopesFor: [{ subjects: string[] }, string];
  importEnvelopes: [{ envelopes: string }, unknown];
  putBlob: [{ hash: Uint8Array; data: Uint8Array }, void];
  getBlob: [{ hash: Uint8Array }, Uint8Array | null];
  blake3Hash: [{ data: Uint8Array }, Uint8Array];
  getAllVersionVectors: [object, unknown];
  getVersionVectorsForDrive: [{ drive: string }, unknown];
  getDriveSubjects: [{ drive: string }, string[]];
  sh: [ClientDbShellRun, string];
  driveSchemaFrames: [{ drive: string }, Uint8Array[]];
  cacheDriveSchema: [{ payload: Uint8Array }, void];
  receiveAgentLog: [{ payload: Uint8Array }, void];
  cachedPropertyIdentity: [
    { subject: string },
    { ontology: string; shortname: string; datatype: string } | null,
  ];
  applyStateUpdates: [
    { subjects: string[]; states: Uint8Array[]; skipped?: number[] },
    number,
  ];
  getVersionVectorsForSubjects: [{ subjects: string[] }, unknown];
  indexPendingSearch: [{ limit: number }, number];
  createPeerSession: [
    {
      drive: string;
      expectedPeer?: string;
      challenge: string;
      ownAgent?: string;
    },
    number,
  ];
  handlePeerFrame: [
    { session: number; frame: Uint8Array },
    { frames: number[][]; changed: string[]; ephemeral?: number[] },
  ];
  canSendPeerFrame: [{ session: number; subject: string }, boolean];
  peerReconcileDue: [{ session: number }, boolean];
  closePeerSession: [{ session: number }, void];
  // Cloud Vault. These live in the worker because it holds the only Db handle;
  // the network half stays on the main thread, where the control-plane session
  // and CORS setup already work. What crosses this boundary is ciphertext.
  vaultExport: [
    {
      driveSubject: string;
      key: Uint8Array;
      keyEpoch: number;
      drivePseudonym: string;
      devicePubkey: string;
      segment: number;
      checkpointN: number;
      driveHasCheckpoint: boolean;
      observedLanes: Record<string, number>;
      currentStateOnly?: boolean;
      /** The control plane's `max_object_parts`; absent: one object. */
      maxObjectParts?: number;
    },
    VaultExportResult | null,
  ];
  vaultExportPart: [{ objectKey: string }, Uint8Array];
  vaultExportClose: [{ objectKey: string }, void];
  vaultImport: [
    {
      key: Uint8Array;
      keyEpoch: number;
      drivePseudonym: string;
      devicePubkey: string;
      objects: { objectKey: string; sealed: Uint8Array }[];
      /** The drive being restored; entries outside it are left out. */
      driveSubject?: string;
    },
    VaultImportSummary,
  ];
  vaultLane: [
    { drivePseudonym: string; laneHeads: Record<string, number> },
    VaultLane,
  ];
  vaultPullPlan: [
    {
      drivePseudonym: string;
      devicePubkey: string;
      laneHeads: Record<string, number>;
      objectKeys: string[];
      publishedCheckpoint: number;
      unsupersededCheckpoints: number[];
    },
    VaultPullPlan,
  ];
  vaultCommitSegment: [
    { drivePseudonym: string; devicePubkey: string; segment: number },
    void,
  ];
  // File bytes (`planning/vault-file-blobs.md`): hashing, chunking, sealing
  // and opening are Rust; the main thread only moves sealed chunks.
  vaultFileChunks: [{ driveSubject: string }, Map<string, string[]>];
  vaultBlobPresent: [{ hash: string }, boolean];
  vaultBlobOpen: [
    { hash: string; key: Uint8Array; keyEpoch: number },
    VaultBlobPlan,
  ];
  vaultBlobChunk: [
    { hash: string; key: Uint8Array; keyEpoch: number; index: number },
    Uint8Array,
  ];
  vaultBlobClose: [object, void];
  vaultBlobRestore: [
    {
      key: Uint8Array;
      keyEpoch: number;
      blobId: string;
      chunks: Uint8Array[];
      wanted: string[];
    },
    VaultBlobRestoreResult,
  ];
}

export type RpcType = keyof ClientDbRpc;
export type RpcReq<K extends RpcType> = ClientDbRpc[K][0];
export type RpcRes<K extends RpcType> = ClientDbRpc[K][1];

/** Message types sent from main thread to worker: one per RPC method, the
 *  request fields flat beside `type` and the request `id`. */
export type WorkerRequest = {
  [K in RpcType]: { id: number; type: K } & RpcReq<K>;
}[RpcType];

function writeOutbox(write: ClientDbOutboxWrite): void {
  db!.outboxWrite(
    write.agent,
    JSON.stringify(write.puts),
    JSON.stringify(write.deletes),
  );
}

/** Message types sent from worker back to main thread. `clean`: every write so
 *  far is on disk, so ending the worker loses nothing. A periodic flush says so
 *  too, with a `flushed` message. */
export type WorkerResponse = {
  id: number;
  clean?: boolean;
  t?: WorkerTiming;
} & ({ type: 'ok'; data?: unknown } | { type: 'error'; message: string });

/** How long a message waited in {@link workQueue} before its handler ran
 *  (`q`) and how long the handler took (`w`), in milliseconds. Measured here
 *  because the worker's clock is not the page's. */
export interface WorkerTiming {
  q: number;
  w: number;
}

/** Persist what was written, now. Per-write redb commits use
 *  `Durability::None`; see the periodic tick below. */
function flushNow(): void {
  dirty = true;
  db!.flush();
  dirty = false;
}

// A save is acknowledged only after the snapshot and its queued commits
// have crossed the same durability barrier. A failed flush leaves dirty set
// for the periodic retry and rejects the whole run.
function flushSnapshots(items: { outbox?: ClientDbOutboxWrite }[]): void {
  for (const item of items) {
    if (item.outbox) writeOutbox(item.outbox);
  }

  flushNow();
}

const putOne = {
  putResourceWithSnapshot: (m: RpcReq<'putResourceWithSnapshot'>) =>
    m.snapshot
      ? db!.putResourceWithSnapshot(m.jsonAd, m.snapshot)
      : db!.putResource(m.jsonAd),
  putLoroSnapshot: (m: RpcReq<'putLoroSnapshot'>) =>
    db!.putLoroSnapshot(
      m.subject,
      m.snapshot,
      m.lastCommit ?? null,
      m.replace ?? null,
    ),
};

/**
 * Store a batch with one flush. The database refuses a whole batch for one bad
 * item, so then the items are stored one by one and only the bad ones fail.
 * That happens here and not in the tab, so nothing sent later (a removal, a
 * newer write) can get in between. Storing an item again is harmless, and its
 * outbox rows were not written yet: those only follow a stored item.
 */
async function putBatch<T extends { outbox?: ClientDbOutboxWrite }>(
  { items, perItem }: { items: T[]; perItem?: boolean },
  putAll: () => Promise<void>,
  put: (item: T) => Promise<void>,
): Promise<BatchErrors> {
  const errors: BatchErrors = items.map(() => null);

  try {
    await putAll();
  } catch (batchError) {
    // After a trap nothing works until the page replaced this worker.
    if (!perItem || batchError instanceof WebAssembly.RuntimeError)
      throw batchError;

    for (const [i, item] of items.entries()) {
      try {
        await put(item);
      } catch (e) {
        if (e instanceof WebAssembly.RuntimeError) throw e;
        errors[i] = errorMessage(e);
      }
    }
  }

  flushSnapshots(items.filter((_, i) => errors[i] === null));

  return errors;
}

type Handlers = {
  [K in RpcType]: (req: RpcReq<K>) => RpcRes<K> | Promise<RpcRes<K>>;
};

const handlers: Handlers = {
  // Return the per-phase init timings so the main thread can fold the
  // worker-side WASM/OPFS boot into its perf trace.
  init: msg => {
    initPromise ??= doInit(
      msg.wasmUrl,
      msg.wasmModule,
      msg.baseUrl,
      msg.dbName,
      msg.dbKey,
      msg.migrateLegacy,
      msg.discardUndecryptable,
      msg.unhostedDrives,
    );

    return initPromise;
  },
  canSendPeerFrame: m => db!.canSendPeerFrame(m.session, m.subject),
  peerReconcileDue: m => db!.peerReconcileDue(m.session),
  createPeerSession: m =>
    db!.createPeerSession(m.drive, m.expectedPeer, m.challenge, m.ownAgent),
  handlePeerFrame: m => db!.handlePeerFrame(m.session, m.frame),
  closePeerSession: m => db!.closePeerSession(m.session),
  getResource: m => db!.getResource(m.subject),
  // One round trip for a whole list: opening a chat asks for every message and
  // part at once, and a postMessage per subject queued behind boot-time sync
  // traffic made that the slow part of the open.
  getResourcesWithSnapshots: async m => {
    const rows: Rows = [];

    for (const subject of m.subjects) {
      rows.push(await db!.getResourceWithSnapshot(subject));
    }

    return rows;
  },
  // One wasm call reads the stored row and its snapshot, without decoding the
  // CRDT history on the way (the tab imports the snapshot into its own doc).
  getResourceWithSnapshot: m => db!.getResourceWithSnapshot(m.subject),
  putResource: async m => {
    await db!.putResource(m.jsonAd);
    dirty = true;
  },
  // Batch put: one postMessage for a whole seed loop. Processed in order, so
  // ordering-sensitive callers (properties seeded before others) are safe.
  putResources: async m => {
    for (const jsonAd of m.jsonAds) {
      await db!.putResource(jsonAd);
    }

    dirty = true;
  },
  putResourceWithSnapshot: async m => {
    await putOne.putResourceWithSnapshot(m);
    flushSnapshots([m]);
  },
  putResourcesWithSnapshots: m =>
    putBatch(
      m,
      () =>
        db!.putResourcesWithSnapshots(
          m.items.map(item => item.jsonAd),
          m.items.map(item => item.snapshot ?? null),
        ),
      putOne.putResourceWithSnapshot,
    ),
  putLoroSnapshot: async m => {
    await putOne.putLoroSnapshot(m);
    flushSnapshots([m]);
  },
  putLoroSnapshots: m =>
    putBatch(
      m,
      () =>
        db!.putLoroSnapshots(
          m.items.map(item => item.subject),
          m.items.map(item => item.snapshot),
          m.items.map(item => item.lastCommit ?? null),
          m.items.map(item => !!item.replace),
        ),
      putOne.putLoroSnapshot,
    ),
  outboxEntries: m => db!.outboxEntries(m.agent) as string[],
  outboxWrite: m => {
    writeOutbox(m);

    // Envelopes (a signed genesis or destroy) and offline cursors are written
    // durably; a plain dirty bit waits for the periodic tick.
    if (m.durable) flushNow();
    else dirty = true;
  },
  applyPeerCommit: async m => {
    await db!.applyPeerCommit(m.commitJsonAd);
    dirty = true;
  },
  applyCommit: async m => {
    await db!.applyCommit(m.commitJsonAd);
    dirty = true;
  },
  removeResource: async m => {
    await db!.removeResource(m.subject, m.destroyedAt);
    dirty = true;
  },
  query: m =>
    db!.query(
      m.property ?? null,
      m.value ?? null,
      m.sortBy ?? null,
      m.sortDesc ?? null,
      m.limit ?? null,
      m.offset ?? null,
      m.includeResources ?? null,
      m.drive ?? null,
      m.filters ?? null,
      m.aggregation ?? null,
      m.expressionFilters ?? null,
      m.includeTrashed ?? null,
    ),
  search: m =>
    db!.search(
      m.query,
      m.limit ?? null,
      m.parents ?? null,
      m.filters ?? null,
      m.includeTrashed ?? null,
      m.withStatus ?? null,
    ),
  allSubjects: () => db!.allSubjects(),
  populate: async () => {
    await db!.populate();
    dirty = true;
  },
  // Durability on demand. Writes commit with `Durability::None` and are only
  // persisted by a later Immediate commit, which otherwise happens on the
  // periodic tick below, so until it lands a reload rolls the writes back.
  // Callers about to do something a rollback would ruin (reload, navigate
  // away, go offline) need to be able to ask for it rather than wait and hope.
  flush: () => {
    db!.flush();
    dirty = false;
  },
  // The last message a worker gets, when its page goes into the back/forward
  // cache. Dropping the database closes its OPFS handle at once: a worker that
  // is frozen before it ends would otherwise keep the file locked.
  release: async () => {
    // An open that failed left nothing to close.
    await initPromise?.catch(() => undefined);
    const open = db;
    if (!open) return;

    try {
      flushNow();
    } finally {
      db = null;
      open.free();
    }
  },
  exportAllResources: () => db!.exportAllResources(),
  importAllResources: async m => {
    const count = await db!.importAllResources(m.jsonArray);

    dirty = true;

    return count;
  },
  getLoroSnapshot: m => db!.getLoroSnapshot(m.subject),
  exportCsv: m => db!.exportCsv(m.subject, m.displayRefsAsName),
  historyAttribution: async m =>
    (await db!.historyAttribution(m.subject)) as string,
  envelopesFor: m => db!.envelopesFor(JSON.stringify(m.subjects)) as string,
  importEnvelopes: async m => {
    const imported = (await db!.importEnvelopes(m.envelopes)) as number;

    dirty = true;

    return imported;
  },
  putBlob: m => {
    db!.putBlob(m.hash, m.data);
    dirty = true;
  },
  getBlob: m => db!.getBlob(m.hash),
  blake3Hash: m => db!.blake3Hash(m.data),
  getAllVersionVectors: () => db!.getAllVersionVectors(),
  vaultExport: m =>
    db!.vaultExport(
      m.driveSubject,
      m.key,
      m.keyEpoch,
      m.drivePseudonym,
      m.devicePubkey,
      m.segment,
      // `checkpoint_n` is a u64 on the Rust side; wasm-bindgen wants a BigInt
      // for it and throws "Cannot convert 1 to a BigInt" for a Number, which
      // failed every automatic backup in the browser.
      BigInt(m.checkpointN),
      m.driveHasCheckpoint,
      m.observedLanes,
      m.currentStateOnly ?? false,
      m.maxObjectParts,
    ),
  vaultExportPart: m => db!.vaultExportPart(m.objectKey),
  vaultExportClose: m => db!.vaultExportClose(m.objectKey),
  vaultImport: async m => {
    const summary = await db!.vaultImport(
      m.key,
      m.keyEpoch,
      m.drivePseudonym,
      m.devicePubkey,
      m.objects,
      m.driveSubject,
    );

    // A restore writes a whole drive behind `Durability::None`, and the caller
    // reloads the page the moment this resolves (`onRestored` in `VaultPanel`),
    // so waiting for the 1s tick regularly lost the race: a restore that
    // reported success and silently did nothing. Flush now; we are already
    // inside the work queue, so this cannot race an in-flight mutation.
    try {
      db!.flush();
    } catch (e) {
      // Fall back to the tick rather than failing a restore that did land.
      dirty = true;
      console.error('[ClientDb] flush after vault import failed:', e);
    }

    return summary;
  },
  vaultLane: m => db!.vaultLane(m.drivePseudonym, m.laneHeads),
  vaultPullPlan: m =>
    db!.vaultPullPlan(
      m.drivePseudonym,
      m.devicePubkey,
      m.laneHeads,
      m.objectKeys,
      m.publishedCheckpoint,
      m.unsupersededCheckpoints,
    ),
  // Backup completion must survive an immediate reload, or the cursor is lost
  // and the same data uploads again. Keep the retry armed if flush fails, but
  // propagate that failure so the caller cannot report a completed backup.
  vaultCommitSegment: m => {
    db!.vaultCommitSegment(m.drivePseudonym, m.devicePubkey, m.segment);
    flushNow();
  },
  vaultFileChunks: m => db!.vaultFileChunks(m.driveSubject),
  vaultBlobPresent: m => db!.vaultBlobPresent(m.hash),
  vaultBlobOpen: m => db!.vaultBlobOpen(m.hash, m.key, m.keyEpoch),
  vaultBlobChunk: m => db!.vaultBlobChunk(m.hash, m.key, m.keyEpoch, m.index),
  vaultBlobClose: () => db!.vaultBlobClose(),
  vaultBlobRestore: async m => {
    const result: VaultBlobRestoreResult = await db!.vaultBlobRestore(
      m.key,
      m.keyEpoch,
      m.blobId,
      m.chunks,
      m.wanted,
    );

    // Same reasoning as `vaultImport`: a restore may be followed by a reload.
    if (result.status === 'restored') {
      try {
        db!.flush();
      } catch (e) {
        dirty = true;
        console.error('[ClientDb] flush after vault blob restore failed:', e);
      }
    }

    return result;
  },
  getVersionVectorsForDrive: m => db!.getVersionVectorsForDrive(m.drive),
  // Search entries are about three quarters of a pulled resource's index
  // writes; they are added afterwards by `indexPendingSearch`.
  applyStateUpdates: async m => {
    const applied = await db!.applyStateUpdates(
      m.subjects,
      m.states,
      true,
      m.skipped,
    );

    dirty = true;

    return applied;
  },
  indexPendingSearch: async m => {
    const done = await db!.indexPendingSearch(m.limit);

    if (done > 0) dirty = true;

    return done;
  },
  getDriveSubjects: m => db!.getDriveSubjects(m.drive),
  sh: async m => {
    const out = (await db!.sh(
      m.script,
      m.agent,
      shellSigner(m.signKey),
      m.drive,
      m.drives,
    )) as string;

    // A script may have written; the commits it made are flushed by the call.
    dirty = true;

    return out;
  },
  driveSchemaFrames: async m => (await db!.driveSchemaFrames?.(m.drive)) ?? [],
  cacheDriveSchema: m => {
    db!.cacheDriveSchema?.(m.payload);
    dirty = true;
  },
  receiveAgentLog: async m => {
    await db!.receiveAgentLog?.(m.payload);
  },
  cachedPropertyIdentity: m => db!.cachedPropertyIdentity?.(m.subject) ?? null,
  getVersionVectorsForSubjects: m =>
    db!.getVersionVectorsForSubjects(m.subjects),
};

/** `init` creates the database, `flush` has always run without waiting for it,
 *  and `release` also ends a worker whose open failed. */
const WITHOUT_DB = new Set<RpcType>(['init', 'flush', 'release']);

async function handleMessage(msg: WorkerRequest): Promise<unknown> {
  const handler = handlers[msg.type] as
    | ((req: WorkerRequest) => unknown)
    | undefined;

  if (!handler) throw new Error(`Unknown message type: ${msg.type as string}`);
  if (!WITHOUT_DB.has(msg.type)) await ensureInit();

  return handler(msg);
}

/**
 * Per-phase init timings (ms), measured on the worker's own clock and returned
 * to the main thread in the `init` ack so the OPFS/WASM boot — which is
 * otherwise invisible to the main-thread perf trace — shows up in
 * `__atomicPerf`. Durations are clock-independent, so no epoch reconciliation
 * is needed.
 */
export interface ClientDbInitTimings {
  wasmImportMs: number;
  wasmInstantiateMs: number;
  dbOpenMs: number;
  totalMs: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

async function doInit(
  wasmUrl: string,
  wasmModule: WebAssembly.Module | undefined,
  baseUrl?: string,
  dbName?: string,
  dbKey?: Uint8Array,
  migrateLegacy?: boolean,
  discardUndecryptable?: boolean,
  unhostedDrives?: string[],
): Promise<ClientDbInitTimings> {
  // Dynamic import of the WASM glue code.
  // The URL should point to the directory containing atomic_wasm.js and atomic_wasm_bg.wasm
  const t0 = performance.now();
  const wasm = await import(/* webpackIgnore: true */ wasmUrl);
  const t1 = performance.now();
  // Compile + instantiate the WASM module. The binary is named explicitly
  // instead of left to wasm-bindgen's `import.meta.url` default, which would
  // drop any version query on `wasmUrl` and pair this glue with a binary from
  // a different build — see `wasmBinaryUrl`.
  await wasm.default({ module_or_path: wasmModule ?? wasmBinaryUrl(wasmUrl) });
  const t2 = performance.now();

  // One-time migration of the legacy shared DB file into the per-agent
  // `dbName`. Must run BEFORE `ClientDb.open` takes the OPFS handle. A failed
  // migration must not block opening the new DB — the legacy file is left in
  // place for a later attempt.
  if (migrateLegacy && dbName && dbName !== 'atomic_data.redb') {
    try {
      await wasm.migrateLegacyClientDb(dbName, dbKey ?? undefined);
    } catch (e) {
      // When the browser is withholding storage there is no legacy file to
      // migrate and never will be, so this failure is expected and says
      // nothing the open below won't say better. Staying quiet here avoids
      // reporting the same condition twice, with a stack trace, per load.
      if (!isStorageBlockedDbError(e)) {
        console.warn('[ClientDb] legacy DB migration failed:', e);
      }
    }
  }

  // `ClientDb.open` opens the OPFS-backed database (acquire OPFS handle, open
  // redb, run migrations). `openClientDb` adds one recovery step: an existing
  // file this agent's key can no longer decrypt is deleted and recreated — but
  // only when the caller passed `discardUndecryptable`, having established that
  // the key is unrecoverable rather than just missing here. Every other open
  // failure still propagates.
  const opened = await openClientDb(wasm, {
    baseUrl: baseUrl ?? undefined,
    dbName: dbName ?? undefined,
    dbKey: dbKey ?? undefined,
    discardUndecryptable: discardUndecryptable ?? false,
  });
  db = opened.db;
  await migrateIndexKeys(db);
  await migrateMessages(db, unhostedDrives ?? []);
  scheduleRowRightsRefresh(db);
  const t3 = performance.now();

  return {
    wasmImportMs: round2(t1 - t0),
    wasmInstantiateMs: round2(t2 - t1),
    dbOpenMs: round2(t3 - t2),
    totalMs: round2(t3 - t0),
  };
}

/** Resources the index rebuild handles per slice: small enough to report
 *  often, large enough that the round trips cost nothing. */
const INDEX_MIGRATION_SLICE = 100;

/**
 * Rebuilds the atom indexes of a database written with an older key layout,
 * before anything is served from it (a query would miss rows). Progress goes to
 * the page as `migration-progress` messages. Runs inside `init`, so the page
 * only sees the database as ready once this is done.
 */
async function migrateIndexKeys(opened: WasmModule): Promise<void> {
  if (!opened.indexMigrationPending?.()) return;

  const report = (done: number, total: number, finished: boolean) =>
    self.postMessage({ type: 'migration-progress', done, total, finished });

  report(0, 0, false);

  for (;;) {
    const step = JSON.parse(opened.migrateIndexKeysStep(INDEX_MIGRATION_SLICE));
    report(step.done, step.total, step.finished);

    if (step.finished) return;

    // Let the worker answer other messages (they queue behind `init`).
    await new Promise(resolve => setTimeout(resolve, 0));
  }
}

/** Messages the chat migration handles per slice (whole chats at a time). */
const MESSAGE_MIGRATION_SLICE = 500;

/**
 * Moves old chat messages into chat log pages (`planning/chat-log.md`): the
 * `Message` resources of group chats and comments, then the `ai-message`
 * resources of AI chats. Pages are written for the drives that exist only in
 * this browser; for a drive a server hosts the server makes them and this only
 * drops cached messages that already have their entry. Progress goes to the page
 * as `migration-progress` messages, like the index rebuild. Runs inside
 * `init`.
 */
async function migrateMessages(
  opened: WasmModule,
  unhostedDrives: string[],
): Promise<void> {
  const drives = JSON.stringify(unhostedDrives);

  await runChatMigration(opened.messageMigrationPending?.(), () =>
    opened.migrateMessagesStep(MESSAGE_MIGRATION_SLICE, drives),
  );
  await runChatMigration(opened.aiChatMigrationPending?.(), () =>
    opened.migrateAiChatsStep(MESSAGE_MIGRATION_SLICE, drives),
  );
}

async function runChatMigration(
  pending: boolean | undefined,
  step: () => Promise<string>,
): Promise<void> {
  if (!pending) return;

  const report = (done: number, total: number, finished: boolean) =>
    self.postMessage({
      type: 'migration-progress',
      phase: 'messages',
      done,
      total,
      finished,
    });

  report(0, 0, false);

  for (;;) {
    const result = JSON.parse(await step());
    report(result.done, result.total, result.finished);

    if (result.finished) return;

    await new Promise(resolve => setTimeout(resolve, 0));
  }
}

/** Rows compared per slice: small enough that a request waits a few tens of
 *  milliseconds for one at most. */
const ROW_RIGHTS_SLICE = 25;
const ROW_RIGHTS_PAUSE_MS = 50;

/**
 * Brings stored rows whose rights properties differ from their document back in
 * line (`lib/src/db/row_rights.rs`): this store decides from them what a WebRTC
 * peer may read. Most databases have nothing to do. Not part of `init`: every
 * slice goes through `workQueue`, between the other requests, and the next open
 * carries on where this one stopped.
 */
function scheduleRowRightsRefresh(opened: WasmModule): void {
  const failed = (e: unknown) => {
    console.error('[ClientDb] checking stored rows failed:', e);
    reportTrap(e);
  };

  const next = () => {
    workQueue = workQueue.then(async () => {
      if (db !== opened) return;

      try {
        const step = JSON.parse(
          await opened.refreshRowRightsStep(ROW_RIGHTS_SLICE),
        );
        dirty = true;

        if (!step.finished) setTimeout(next, ROW_RIGHTS_PAUSE_MS);
      } catch (e) {
        failed(e);
      }
    });
  };

  try {
    if (opened.rowRightsRefreshPending?.()) setTimeout(next, 0);
  } catch (e) {
    failed(e);
  }
}

async function ensureInit(): Promise<void> {
  if (initPromise) {
    await initPromise;
  }

  if (!db) {
    throw new Error('ClientDb not initialized. Send an "init" message first.');
  }
}

// Serialize all message handling. Without this, an `async self.onmessage`
// dispatcher invokes a fresh handler per incoming message, all running
// concurrently — a `query` posted right after a burst of `putResource`
// messages would race the puts and return empty results because the index
// writes hadn't landed yet. Symptom: on initial drive-sync, every
// `useCollection`/`useChildren` would do a redundant `/query` GET to the
// server because the local DB query came back with 0 hits.
let workQueue: Promise<void> = Promise.resolve();

// Per-write redb commits use `Durability::None` (no fsync) for throughput;
// every handler that writes sets `dirty` itself (or flushes on the spot);
// they're only persisted to OPFS once a *subsequent* Immediate commit
// (`db.flush()`) lands. Without that, every write is rolled back on the next
// open (a page reload) — invisible online (the server re-fetches) but data
// loss when offline. So we flush on a short periodic tick whenever there have
// been writes since the last flush, mirroring the native server's flush tick
// (server/src/serve.rs). One fsync amortises a whole sync burst instead of
// paying one per write; an idle tab (no writes) does nothing.
const FLUSH_INTERVAL_MS = 1000;
let dirty = false;

setInterval(() => {
  if (!dirty || !db) return;

  // Route the flush through the same queue as writes so it never races an
  // in-flight mutation against the single redb instance.
  workQueue = workQueue.then(async () => {
    // Flushed since, or closed by a `release`.
    if (!dirty || !db) return;

    try {
      flushNow();
      self.postMessage({ type: 'flushed' });
    } catch (e) {
      // Still dirty, so the next tick retries; a transient flush failure
      // shouldn't permanently strand un-persisted writes.
      console.error('[ClientDb] OPFS flush failed:', e);
      reportTrap(e);
    }
  });
}, FLUSH_INTERVAL_MS);

type ApplyStatesRequest = Extract<WorkerRequest, { type: 'applyStateUpdates' }>;
type BackgroundRequest = Extract<
  WorkerRequest,
  { type: 'applyStateUpdates' | 'importEnvelopes' | 'indexPendingSearch' }
>;

/** The most pulled resources one write carries. A read or a save that arrives
 *  meanwhile waits for at most one such write. */
const MAX_COALESCED_STATES = 200;

/** Work of a drive pull (pulled states, their envelopes, search indexing),
 *  waiting for the worker to have nothing else to do. A first pull queues
 *  dozens of batches of 100 faster than they are stored; kept in `workQueue`
 *  they held back every read and every save checkpoint until the last one. */
const background: {
  msg: BackgroundRequest;
  seq: number;
  receivedAt: number;
}[] = [];
/** The `seq` of the newest background request that arrived. */
let lastSeq = 0;
/** For each waiting request that may not overtake pull work, oldest first:
 *  `lastSeq` when it arrived. No background step goes past the first of
 *  them, so states that arrive after a removal are stored after it. */
const marks: number[] = [];
/** Pull work runs between other requests once it has waited this long, so a
 *  steady stream of reads cannot hold it back for good. */
const MAX_BACKGROUND_WAIT_MS = 250;
/** When the last background step ended. */
let backgroundRanAt = 0;
/** Messages in `workQueue` that have not finished. */
let foreground = 0;
let backgroundScheduled = false;

/** Requests that may run before queued pull work. A read that overtakes a
 *  pulled state returns what it would have returned a moment earlier, and
 *  these writes merge with the stored document, as a pulled state does, so
 *  either order gives the same result. Everything else (a removal, a
 *  replacing write, a flush) keeps its place behind the pull work that
 *  arrived before it. */
const OVERTAKES_PULL = new Set<RpcType>([
  'getResource',
  'getResourceWithSnapshot',
  'getResourcesWithSnapshots',
  'getLoroSnapshot',
  'query',
  'search',
  'getBlob',
  'outboxEntries',
  'outboxWrite',
  'putResourceWithSnapshot',
  'putResourcesWithSnapshots',
]);

function overtakesPull(msg: WorkerRequest): boolean {
  if (msg.type === 'putLoroSnapshot') return !msg.replace;
  if (msg.type === 'putLoroSnapshots') return !msg.items.some(i => i.replace);

  return OVERTAKES_PULL.has(msg.type);
}

/**
 * A WASM trap (a Rust panic or abort) poisons the instance: lock and borrow
 * state held at the trap stays held, so later calls fail or never answer.
 * Raise it as an uncaught error so the page replaces this worker. A trap in
 * an async WASM call already arrives that way, never settling its promise.
 */
function reportTrap(error: unknown): void {
  if (error instanceof WebAssembly.RuntimeError)
    globalThis.reportError?.(error);
}

/** An error's message, with the panic behind it when it is a WASM trap. */
function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);

  return error instanceof WebAssembly.RuntimeError && lastPanic
    ? `${message} (${lastPanic})`
    : message;
}

function respond(
  id: number,
  outcome: { data: unknown } | { error: unknown },
  t?: WorkerTiming,
) {
  const response: WorkerResponse =
    'error' in outcome
      ? {
          id,
          type: 'error',
          message: errorMessage(outcome.error),
          clean: !dirty,
          t,
        }
      : { id, type: 'ok', data: outcome.data, clean: !dirty, t };

  self.postMessage(response);
}

async function run(msg: WorkerRequest, receivedAt: number): Promise<void> {
  const startedAt = performance.now();
  const timing = (): WorkerTiming => ({
    q: startedAt - receivedAt,
    w: performance.now() - startedAt,
  });

  try {
    const data = await handleMessage(msg);
    respond(msg.id, { data }, timing());
  } catch (error) {
    respond(msg.id, { error }, timing());
    reportTrap(error);
  }

  // Ending closes the file too, should the release itself have failed.
  if (msg.type === 'release') self.close();
}

/** Take the oldest background request, unless it arrived after a request that
 *  is waiting to go before it. */
function nextBackground(): BackgroundRequest | undefined {
  if (!background[0] || background[0].seq > (marks[0] ?? Infinity)) return;

  return background.shift()!.msg;
}

/** Run the oldest background request. Pulled states that follow each other
 *  are applied as one transaction, so a page that several of them touch (a
 *  parent's member list) is written once. */
async function runBackground(): Promise<void> {
  const first = nextBackground();

  if (!first) return;
  if (first.type === 'applyStateUpdates') await applyStates(first);
  else await run(first, performance.now());

  backgroundRanAt = performance.now();
}

async function applyStates(first: ApplyStatesRequest): Promise<void> {
  const msgs: ApplyStatesRequest[] = [first];
  let count = first.subjects.length;

  while (
    background[0]?.msg.type === 'applyStateUpdates' &&
    count < MAX_COALESCED_STATES
  ) {
    const next = nextBackground() as ApplyStatesRequest | undefined;

    if (!next) break;
    msgs.push(next);
    count += next.subjects.length;
  }

  try {
    const skipped: number[] = [];
    const applied = await handleMessage({
      id: first.id,
      type: 'applyStateUpdates',
      skipped,
      subjects: msgs.flatMap(m => m.subjects),
      states: msgs.flatMap(m => m.states),
    });

    if (msgs.length === 1) {
      respond(first.id, { data: applied });

      return;
    }

    // The Rust writer lists skipped positions in input order. Do not
    // attribute a parked or malformed update to a neighbouring request.
    if (count - skipped.length !== applied) {
      throw new Error('The database did not report which updates were skipped');
    }

    let offset = 0;
    let cursor = 0;

    for (const msg of msgs) {
      const start = cursor;
      offset += msg.subjects.length;
      while (cursor < skipped.length && skipped[cursor]! < offset) cursor++;
      respond(msg.id, { data: msg.subjects.length - (cursor - start) });
    }
  } catch (error) {
    msgs.forEach(m => respond(m.id, { error }));
    reportTrap(error);
  }
}

/** Whether pull work has waited too long: since it arrived, or since the last
 *  step when there is more of it. */
function backgroundIsOverdue(): boolean {
  if (!background[0]) return false;
  const since = Math.max(background[0].receivedAt, backgroundRanAt);

  return performance.now() - since > MAX_BACKGROUND_WAIT_MS;
}

/** Take one background step when nothing else is queued. The timer lets
 *  messages that arrived during the previous step be dispatched first. */
function scheduleBackground(): void {
  if (backgroundScheduled || background.length === 0) return;

  backgroundScheduled = true;
  setTimeout(() => {
    backgroundScheduled = false;
    // The last foreground message to finish schedules again.
    if (foreground > 0) return;

    workQueue = workQueue.then(runBackground).then(scheduleBackground);
  }, 0);
}

self.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;

  // Validate each pair of arrays before combining requests. An unmatched
  // subject would otherwise receive the next caller's document.
  if (
    msg.type === 'applyStateUpdates' &&
    msg.subjects.length !== msg.states.length
  ) {
    respond(msg.id, { error: 'Expected one state per subject' });

    return;
  }

  if (
    msg.type === 'applyStateUpdates' ||
    msg.type === 'importEnvelopes' ||
    msg.type === 'indexPendingSearch'
  ) {
    background.push({ msg, seq: ++lastSeq, receivedAt: performance.now() });
    scheduleBackground();

    return;
  }

  const mark = overtakesPull(msg) ? undefined : lastSeq;
  const receivedAt = performance.now();

  if (mark !== undefined) marks.push(mark);

  foreground++;
  workQueue = workQueue.then(async () => {
    if (mark !== undefined) {
      // Requests run in order of arrival, so `marks[0]` is this one's.
      while (background[0] && background[0].seq <= mark) await runBackground();
      marks.shift();
    }

    await run(msg, receivedAt);

    if (backgroundIsOverdue()) await runBackground();
    if (--foreground === 0) scheduleBackground();
  });
};
