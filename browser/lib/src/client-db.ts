/**
 * ClientDbWorker: typed async wrapper around the WASM ClientDb.
 *
 * Multi-tab strategy: **leader-owns-DB + BroadcastChannel fanout**.
 *
 * - Every tab constructs a `ClientDbWorker`. Each tab `navigator.locks.request`s
 *   the `atomic-db-leader:<dbName>` lock.
 * - One tab gets the lock — it becomes the **leader**. The leader spawns a
 *   dedicated worker, opens the OPFS handle, and answers DB calls locally.
 * - Other tabs are **followers**. They forward every DB call over a
 *   `BroadcastChannel` to the leader and await a response tagged by their
 *   tab id + request id.
 * - When the leader tab closes, its lock releases; a waiting follower's lock
 *   callback fires and it promotes itself to leader.
 *
 * Why not SharedWorker: Firefox/Safari don't expose `createSyncAccessHandle`
 * in SharedWorker, and Playwright's headless Chromium doesn't expose
 * `Worker` inside SharedWorker scope. Plain DedicatedWorker + navigator.locks
 * works in every evergreen browser and every automation runner.
 *
 * Usage:
 * ```ts
 * const clientDb = new ClientDbWorker('/wasm/atomic_wasm.js', '/wasm/client-db-worker.js');
 * await clientDb.init('https://myserver.com');
 * ```
 */

import { readStoredUnhostedDrives } from './unhosted-drives-storage.js';
import { readLocalSearchAnswer, type SearchOpts } from './search.js';
import { randomUUID } from './uuid.js';
import {
  publishIndexMigration,
  type IndexMigrationProgress,
} from './client-db-migration.js';
import { asError, RequestCancelledError } from './error.js';
import type { ClientDbShellRun } from './shell-signer.js';
import { versionVectorRecords } from './version-vector-records.js';
import {
  parseHistoryAttribution,
  type HistoryAttribution,
} from './history-attribution.js';
import type {
  Aggregation,
  AggregateOutcome,
  ExpressionFilter,
} from './collection.js';
import type {
  ClientDbInitTimings,
  RpcReq,
  RpcRes,
  RpcType,
  VaultBlobPlan,
  VaultBlobRestoreResult,
  VaultExportResult,
  VaultImportSummary,
  VaultLane,
  VaultPullPlan,
  WorkerRequest,
  WorkerResponse,
} from './client-db.worker.js';
import { perfMark, perfSpan } from './perf-trace.js';
import { recordClientOp, type ClientOpBreakdown } from './client-telemetry.js';

/**
 * Duplicated from `client-db-open.ts` on purpose — do NOT import it here.
 *
 * That module is imported by `client-db.worker.ts`. Importing it from this
 * file too makes it a module shared across the worker boundary, and Vite then
 * hoists it into a common chunk that its worker build references but never
 * emits. The worker's `import` then resolves to the SPA's HTML fallback,
 * fails to parse, and dies with an empty `onerror` — taking the whole local
 * database with it.
 *
 * `client-db-open.test.ts` asserts this literal still matches the exported
 * constant, so the two cannot drift apart silently.
 */
const STORAGE_BLOCKED_MARKER = 'ATOMIC_DB_STORAGE_BLOCKED';

function isStorageBlockedDbError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);

  return message.includes(STORAGE_BLOCKED_MARKER);
}

/**
 * Normalizes a leader-init failure into the error we keep on `_initError`.
 *
 * A browser withholding storage from this origin (private browsing, tracking
 * prevention, blocked site data) is a known, permanent-for-this-session state,
 * not a fault to debug — so it gets the same treatment as the other explained
 * degraded modes here: one actionable sentence. Left raw, it surfaced a wasm
 * stack trace on every single page load. Every other failure passes through
 * untouched, because those we DO want to see in full.
 */
/** `name` of the init error when the browser refuses this site storage, so a
 *  caller that cannot work without it (the demo) can say so in its own words. */
export const STORAGE_BLOCKED_ERROR_NAME = 'StorageBlockedError';

/** Whether this engine exposes the Origin Private File System. */
export function hasOpfs(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.storage?.getDirectory === 'function'
  );
}

function asInitError(e: unknown): Error {
  const message = e instanceof Error ? e.message : String(e);

  // "Another sync access handle has this file open", in Firefox's words and in
  // WebKit's: another tab of this site, or a page or worker of it that has not
  // ended, still holds the database. `InvalidStateError` can mean other things
  // too; the WASM side adds the marker for this one alone. Left raw it reached
  // people as "OPFS unavailable: … JsValue(NoModificationAllowedError …)".
  if (
    message.includes('NoModificationAllowedError') ||
    (isStorageBlockedDbError(e) && message.includes('InvalidStateError'))
  ) {
    return databaseHeldError(
      'Local caching and offline support are off in this tab: another tab ' +
        'or an earlier page of this site is still using the local database. ' +
        'Close the other tabs and reload this one to turn them back on; if ' +
        'that does not help, restart the browser or the app. The app still ' +
        'works meanwhile, reading directly from the server.',
    );
  }

  if (isStorageBlockedDbError(e)) {
    return Object.assign(
      new Error(
        'Local caching and offline support are disabled: this browser is not ' +
          'giving this site access to local storage right now. That is usually ' +
          'private browsing, or a setting that blocks site data or cross-site ' +
          'tracking — but it can also be another tab of this site still ' +
          'holding the local database, in which case a reload clears it. The ' +
          'app still works, reading directly from the server; nothing is kept ' +
          'locally between reloads.',
      ),
      { name: STORAGE_BLOCKED_ERROR_NAME },
    );
  }

  return asError(e);
}

/** `ClientDb.exportCsv`: the CSV, and the Table's name to name the file. */
export interface ClientDbCsvExport {
  name: string;
  csv: string;
}

export interface ClientDbQueryResult {
  subjects: string[];
  resources: string[];
  count: number;
  /** Statistics over every matching resource, when the query asked for them. */
  aggregates?: AggregateOutcome[];
  /** How long the worker held the query: waiting behind earlier messages
   *  (`queueMs`) and running it (`workMs`). Set by this tab's own worker. */
  timing?: { queueMs: number; workMs: number };
}

export interface ClientDbQueryOpts {
  property?: string;
  value?: string;
  /** Extra `(property, value, operator?)` constraints, ANDed with the primary
   * `property`/`value`. `operator` defaults to `eq`. */
  filters?: Array<{ property?: string; value?: string; operator?: string }>;
  sortBy?: string;
  sortDesc?: boolean;
  limit?: number;
  offset?: number;
  includeResources?: boolean;
  /** Drive scope — required for sorted queries. */
  drive?: string;
  /** Statistics to compute over every matching resource, not just this page. */
  aggregation?: Aggregation;
  /** Constraints on values computed per resource, evaluated by the store over the
   *  set the index narrows to. */
  expressionFilters?: ExpressionFilter[];
  /** Also return resources in the Trash. Default false, like the server. */
  includeTrashed?: boolean;
}

/** What a tab writes to the local database for one resource. A resource with
 *  a Loro doc is written as that doc (`loro`): the database derives the row.
 *  `jsonAd` is the row as text, for the resources that have no Loro state of
 *  their own to derive it from (a Commit, or a page without Loro loaded).
 *
 *  A write never drops what is stored: when the stored document holds ops the
 *  snapshot lacks (a Cloud Vault pull wrote there, or another tab saved
 *  first), the database merges the two. `replace` is for a document that is
 *  meant to take the stored one's place and does not descend from it, because
 *  the tab swapped its copy for an authoritative one (a query answered again,
 *  a forced refresh); it is stored as given. */
export type ClientDbRow =
  | {
      kind: 'loro';
      snapshot: Uint8Array;
      lastCommit?: string;
      replace?: boolean;
    }
  | { kind: 'jsonAd'; jsonAd: string; snapshot?: Uint8Array };

const batchPut = {
  putResourceWithSnapshot: 'putResourcesWithSnapshots',
  putLoroSnapshot: 'putLoroSnapshots',
} as const satisfies Partial<Record<RpcType, RpcType>>;

type SnapshotPut = keyof typeof batchPut;

type PendingPut = {
  type: SnapshotPut;
  item: RpcReq<SnapshotPut>;
  resolve: () => void;
  reject: (e: unknown) => void;
};

/** Outbox rows to store (`puts`) and subjects whose row goes (`deletes`),
 *  for one agent's queue. Values are opaque JSON owned by `LocalOutbox`. */
export interface ClientDbOutboxWrite {
  agent: string;
  puts: Array<{ subject: string; value: string }>;
  deletes: string[];
}

/** Options for opening a specific (per-agent) local database. */
export interface ClientDbOptions {
  /** OPFS file name of the database. Defaults to the legacy shared name
   *  (`atomic_data.redb`) so existing callers keep their current DB. */
  dbName?: string;
  /** Encryption key for the database file, passed through to the WASM layer. */
  dbKey?: Uint8Array;
  /** When true (and `dbName` differs from the legacy name), the worker asks
   *  WASM to migrate the legacy shared DB file into `dbName` before opening. */
  migrateLegacy?: boolean;
  /** When true, a `dbName` that cannot be decrypted with `dbKey` is discarded
   *  and recreated instead of failing the open. Off by default: the file may
   *  hold an unhosted drive whose only copy it is (not yet backed up or
   *  synced to another device), and a key that is
   *  missing now is not necessarily gone (see `client-db-open.ts`). */
  discardUndecryptable?: boolean;
  /** The database's WebAssembly, already fetched and compiled. The page can
   *  start that long before this worker exists (the app does it from
   *  index.html), and a compiled module crosses into the worker for free. A
   *  rejection, or none, falls back to the worker fetching it itself. */
  wasmModule?: Promise<WebAssembly.Module | undefined>;
  /** When true, this instance never leads: it does not bid for the leader lock
   *  and never steals it, so it never opens OPFS. It only forwards to a leader
   *  tab over the BroadcastChannel and, with no leader, runs without a local
   *  database. For windows that may be suspended while hidden (the desktop
   *  launcher): a suspended leader stalls every other window. */
  followerOnly?: boolean;
  /** Called when a request to the leader timed out and this tab did not
   *  recover by itself, so the person sees that the local database stopped
   *  answering. Once, until the database works again. */
  onLeaderTimeout?: (error: Error) => void;
  /** Called when {@link ClientDbWorker.isBlocked} changes. */
  onBlockedChange?: (blocked: boolean) => void;
}

/** `name` of the errors that mean another tab of this site holds the local
 *  database, which {@link ClientDbWorker.isBlocked} reports as a state. */
export const DATABASE_HELD_ERROR_NAME = 'DatabaseHeldError';

const databaseHeldError = (message: string): Error =>
  Object.assign(new Error(message), { name: DATABASE_HELD_ERROR_NAME });

type Vectors = Record<string, Record<string, number>>;

/** Where an open went: loading the WebAssembly (`wait`) or opening the
 *  file, with its recovery and migrations (`local`). */
function initBreakdown(
  response: WorkerResponse,
): ClientOpBreakdown | undefined {
  if (response.type !== 'ok') return undefined;
  const timings = response.data as Partial<ClientDbInitTimings> | undefined;
  if (!timings || typeof timings.dbOpenMs !== 'number') return undefined;

  return {
    wait: (timings.wasmImportMs ?? 0) + (timings.wasmInstantiateMs ?? 0),
    local: timings.dbOpenMs,
  };
}

/**
 * Counts a worker call for the client's timing telemetry: its round trip
 * (`clientdb.call`) and its wait in the worker's queue (`clientdb.queue`),
 * which the worker measures itself (`t` on its answer). A query's answer also
 * carries the split, so a slow list can say where its time went.
 */
function recordWorkerTiming(
  pending: PendingRequest,
  response: WorkerResponse,
): void {
  if (pending.sentAt !== undefined) {
    // Opening the database is not a call that waits on other calls; counted
    // together, a 17 s open read as a 17 s read.
    const ms = performance.now() - pending.sentAt;

    if (pending.type === 'init') {
      recordClientOp('clientdb.open', ms, initBreakdown(response));
    } else {
      recordClientOp('clientdb.call', ms);
    }
  }

  const timing = response.t;

  if (!timing) return;
  recordClientOp('clientdb.queue', timing.q);

  if (
    pending.type === 'query' &&
    response.type === 'ok' &&
    response.data &&
    typeof response.data === 'object'
  ) {
    (response.data as ClientDbQueryResult).timing = {
      queueMs: timing.q,
      workMs: timing.w,
    };
  }
}

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  onLeaderChanged?: () => void;
  /** The worker is restarting or the queue ahead of this read advanced. */
  onQueueProgress?: (restarting?: boolean) => void;
  /** The worker of this tab that answers this call; unset for a call to
   *  another tab. */
  worker?: Worker;
  /** Set for calls to this tab's own worker, for timing telemetry. */
  type?: string;
  sentAt?: number;
};

/** This tab gave the database up, to another tab or because its page left,
 *  while our worker still had this call. Internal: it says that the call can go
 *  to the next leader if it is safe to repeat. */
class LeaderLostError extends RequestCancelledError {
  constructor() {
    super('ClientDb leader changed; please retry the operation.');
  }
}

/** One turn at owning the database: from the moment we ask to steal the lock,
 *  or are granted it from the queue, until we lose it or release it. */
type LeaderAttempt = { release: () => void };

/** Legacy shared database file name, used when no `dbName` is given. */
const DEFAULT_DB_NAME = 'atomic_data.redb';

// Lock/channel name prefixes. The instance-level names are suffixed with the
// database name so two different-agent DBs never share a leader — a leader
// only owns *its* OPFS file, and cross-tab RPC must stay within one DB.
const LEADER_LOCK_PREFIX = 'atomic-db-leader';
const RPC_CHANNEL_PREFIX = 'atomic-db-rpc';

/**
 * Point reads that answer in milliseconds from a healthy leader. One that has
 * made no progress through earlier requests for this long means the database
 * is stuck. Time spent behind a queue that is advancing is not a hung read;
 * replies to later requests must never extend a lost read's deadline.
 */
const POINT_READ_TIMEOUT_MS = 10_000;
/** Fresh workers started after a WASM trap, before the tab gives up. */
const MAX_WORKER_RESTARTS = 3;
const POINT_READ_TYPES = new Set([
  'getResource',
  'getResourceWithSnapshot',
  'getLoroSnapshot',
]);

/**
 * One of these can keep the worker busy for minutes: a phone reading in a whole
 * drive from Cloud Vault. The tab that owns the worker knows when it is at one,
 * and tells whoever waits behind it. Without that they took a busy database for
 * a dead one: another tab stole it after ten seconds, which ended the import.
 */
const LONG_RPC_TYPES = new Set([
  'vaultImport',
  'vaultExport',
  'importAllResources',
]);
/** After this long even one of those counts as hung. */
const LONG_RPC_LIMIT_MS = 10 * 60_000;

/** Operations whose result remains valid when repeated by a new DB owner. */
const REPEATABLE_RPC_TYPES = new Set([
  'blake3Hash',
  'getBlob',
  'putBlob', // Content-addressed write of the same bytes.
  'getResource',
  'getResourceWithSnapshot',
  'getResourcesWithSnapshots',
  'query',
  'search',
  'allSubjects',
  'flush',
  'exportAllResources',
  'getLoroSnapshot',
  'historyAttribution',
  'envelopesFor',
  'getAllVersionVectors',
  'getVersionVectorsForDrive',
  'getDriveSubjects',
  'driveSchemaFrames',
  'cacheDriveSchema',
  'receiveAgentLog',
  'cachedPropertyIdentity',
  'indexPendingSearch',
  'getVersionVectorsForSubjects',
  'outboxEntries',
]);

function isRepeatable(msg: Record<string, unknown>): boolean {
  return typeof msg.type === 'string' && REPEATABLE_RPC_TYPES.has(msg.type);
}

/**
 * `'failed'` means leader election timed out: the lock is held by a stale tab
 * that isn't answering `leader-ping`, so we have no leader and aren't the
 * leader either. We park here, fail RPCs fast, and recover automatically if
 * the lock becomes acquirable later (`becomeLeader` flips us back to
 * `'leader'`) or another tab's `leader-announce` reaches us (handler flips us
 * to `'follower'`).
 */
type Role = 'initializing' | 'leader' | 'follower' | 'failed';

// How long we wait for either our own `navigator.locks.request` callback
// to fire OR a `leader-announce` to arrive from another tab. If neither
// happens within this window we assume the lock is held by a ghost
// leader — a prior tab whose `navigator.locks` lease is still active
// but whose BroadcastChannel listener is dead (HMR-killed bundle, top-
// frame crash, background-tab throttling). We then re-request the lock
// with `{ steal: true }` (Chromium-only) to forcibly take over.
//
// Was 30s before the steal-recovery path existed — without recovery,
// the only way out of a ghost-leader stall was to outwait it, so we
// burned 30s of wall time on every cold load behind a stuck tab. 2s
// is comfortably above the observed `leader-ping → leader-announce`
// round-trip even under dagger CPU contention (~50–200ms locally,
// ~500ms–1s on slow CI), so a healthy leader is never misclassified
// as a ghost.
const LEADER_ELECTION_WAIT_MS = 2_000;

// How long a steal gets to complete leader init before we park in degraded
// mode. Distinct from (and larger than) the election wait: post-steal we're
// no longer waiting on a possibly-dead peer, we're waiting on our OWN
// worker's wasm import + OPFS open, which can take seconds on a cold dev
// server. Ends early on success or on a definite failure.
const STEAL_SETTLE_WAIT_MS = 15_000;

// A follower whose request has gone unanswered this long asks the leader if it
// is alive at all. A tab the browser froze or discarded keeps its lock and
// answers nothing, so without this every call would wait out the 30s deadline
// below and the page would sit empty with no error.
const LEADER_LIVENESS_CHECK_MS = 1_000;

// A live leader answers a ping from its main thread in milliseconds, so this
// is generous; a slow worker does not delay the answer, only a dead tab does.
const LEADER_PROBE_WAIT_MS = 1_000;

// How long a worker that was closing when the page went into the back/forward
// cache gets to finish after the page came back. It usually finished long
// before; one that did not was frozen with the page and carries on now. Also
// the time a new worker keeps retrying to open the file (`OpfsBackend::open`).
const RELEASE_WAIT_MS = 5_000;

// The same wait, for the case where nothing was stolen because we already own
// the lock and our own leader init is simply still running. Nothing is
// contended there, so the message this cap produces has to say so: see the
// `still-stuck` branch below.
//
// The election times out on essentially every cold load, because
// `leadershipGained` resolves only after the worker's wasm import and OPFS
// open, which is far more than 2s: CI run 4686 measured `clientdb.election` at
// exactly 2000.3ms and `clientdb.workerInit` at 7948.8ms on the same load.
//
// The cap is deliberately the SAME as the steal's, and raising it is a trap
// worth naming, because it looks like an improvement. Parking makes every
// subsequent write throw `ClientDb unavailable`, and `Resource.save()` then
// rejects a commit the server has already acked, so waiting longer does let a
// write through. But `send()` parks every caller on `initPromise`, and
// `Store.hydrateFromLocalDb` runs BEFORE the server fetch for most subjects,
// so the same wait blocks every read for as long as the boot takes. Measured
// against a worker whose init takes 40s: at 15s a read rejects at 17000ms,
// which is what lets the store fall through and ask the server; raised to 60s
// the same read settles at 40005ms, and a caller with its own budget (a class
// lookup gets 10s per read and three tries) gives up for good instead. Reads
// want to fail fast, writes want to wait. Splitting those two is the fix; one
// number cannot serve both.
const OWN_BOOT_SETTLE_WAIT_MS = 15_000;

// Lock stealing (`navigator.locks.request({ steal: true })`) is attempted on
// every browser. Modern Firefox (and Zen) honors `steal` — verified manually
// against a real ghost lease — despite older notes here claiming it was
// Chromium-only. On an engine that ignores the `steal` dictionary member the
// request just queues behind the ghost, the capped wait below expires, and we
// park in degraded mode — the same outcome the old skip produced, one
// `LEADER_ELECTION_WAIT_MS` later.

type BroadcastMessage =
  | { type: 'leader-ping' }
  | { type: 'leader-announce'; tabId?: string }
  /** A tab got the lock and is opening the database. */
  | { type: 'leader-opening' }
  | {
      type: 'rpc-progress';
      fromTab: string;
      toTab: string;
      id: string;
      restarting?: boolean;
    }
  | {
      type: 'rpc-req';
      fromTab: string;
      id: string;
      payload: Record<string, unknown>;
    }
  | {
      type: 'rpc-res';
      toTab: string;
      id: string;
      ok: true;
      data: unknown;
    }
  | {
      type: 'rpc-res';
      toTab: string;
      id: string;
      ok: false;
      error: string;
    };

export class ClientDbWorker {
  private worker: Worker | null = null;
  /** Set while a worker that trapped is being replaced; see `onWorkerTrap`. */
  private respawning: Promise<void> | null = null;
  private workerRestarts = 0;
  /** What the worker last said about its writes: all of them are on disk. */
  private workerIsClean = false;
  /** The panic message the current worker's WASM reported before trapping. */
  private workerPanic: string | undefined;
  private bc: BroadcastChannel | null = null;
  private role: Role = 'initializing';
  private tabId = randomUUID();
  private nextId = 1;
  private pending = new Map<string, PendingRequest>();
  private observedLeader: string | undefined;
  private blocked = false;
  private workerUrl: string;
  private wasmUrl: string;
  private opts: ClientDbOptions;
  /** Lock + channel names scoped to this instance's database. */
  private leaderLockName: string;
  private rpcChannelName: string;
  private ready = false;
  /** True while the database is parked as `'failed'` only because its own open
   *  is taking long (see `OWN_BOOT_SETTLE_WAIT_MS`), as opposed to having
   *  failed for good. The open is still running and may yet finish. */
  private openIsSlow = false;
  private ownBootIsSlow = false;
  private openWaiters = new Set<(open: boolean) => void>();
  private openStateListeners = new Set<(open: boolean) => void>();

  /** Set while the page is in the back/forward cache, or on its way there:
   *  settles the `initPromise` made on leaving; see `leaveDatabase`. */
  private onReturned: ((opened: Promise<void>) => void) | null = null;
  /** Set when the worker's script did not load. This page asks for one file for
   *  as long as it is open, so it leaves the database to the other tabs. */
  private workerMissing: Error | undefined;
  /** Workers told to close that have not answered yet. */
  private closingWorkers = new Set<Worker>();

  /** Set by `destroy()`. An open still in flight goes silent, instead of
   *  parking in 'failed' and surfacing a stale error; see `openDatabase`. */
  private destroyed = false;
  private seeded = true;
  private initPromise: Promise<void> | null = null;
  private seedPromise: Promise<void> | null = null;
  private _initError: Error | undefined = undefined;
  private _unsupportedEnvironment = false;

  /** Known browser capability limit, rather than an unexpected database failure. */
  get unsupportedEnvironment(): boolean {
    return this._unsupportedEnvironment;
  }

  /** Whether a snapshot write can use the browser's durable storage. */
  get supportsDurablePersistence(): boolean {
    return !this.unsupportedEnvironment;
  }

  /** The attempt that holds the lock or is being granted it. While there is
   *  one, this tab does not steal: it would steal from itself. `worker`
   *  always belongs to this attempt. Work of an attempt that is no longer this
   *  one is stale and must not touch anything. */
  private attempt: LeaderAttempt | null = null;
  /** Aborts our queued leader-lock request; null when none is queued. A
   *  request whose controller is not this one is stale. */
  private leaderLockAbort: AbortController | null = null;
  /** The last timed-out call that this tab may still recover from. Kept after
   *  it was reported, so it is reported once, until there is a new leader. */
  private leaderTimeout: {
    timer?: ReturnType<typeof setTimeout>;
    /** Absent once reported. */
    report?: () => void;
  } | null = null;
  /** Resolved when we become leader (own the DB locally). */
  private onBecameLeader!: () => void;
  private leadershipGained!: Promise<void>;
  /** Resolved when we observe an announce from another leader tab. */
  private onObservedLeader!: () => void;
  private leaderObserved!: Promise<void>;

  /** Our own worker is still opening after reads have fallen back. */
  get isOpeningInBackground(): boolean {
    return this.openIsSlow && this.ownBootIsSlow;
  }

  get initError(): Error | undefined {
    return this._initError;
  }

  /** Another tab holds the database and does not answer for it. Over as soon
   *  as the database answers, through that tab or in this one. */
  get isBlocked(): boolean {
    return this.blocked;
  }

  private setBlocked(blocked: boolean): void {
    if (this.blocked === blocked || this.destroyed) return;
    this.blocked = blocked;
    this.opts.onBlockedChange?.(blocked);
  }

  constructor(wasmUrl: string, workerUrl?: string, opts?: ClientDbOptions) {
    this.wasmUrl = wasmUrl;
    this.workerUrl = workerUrl ?? '';
    this.opts = opts ?? {};
    const dbName = this.opts.dbName ?? DEFAULT_DB_NAME;
    this.leaderLockName = `${LEADER_LOCK_PREFIX}:${dbName}`;
    this.rpcChannelName = `${RPC_CHANNEL_PREFIX}:${dbName}`;
    this.resetElection();
  }

  private resetElection(): void {
    this.leadershipGained = new Promise<void>(r => {
      this.onBecameLeader = r;
    });
    this.leaderObserved = new Promise<void>(r => {
      this.onObservedLeader = r;
    });
  }

  async init(baseUrl?: string): Promise<void> {
    this.baseUrl = baseUrl;
    if (this.initPromise) return this.initPromise;
    this.watchPage(true);
    this.initPromise = this.doInit(baseUrl);

    return this.initPromise;
  }

  private baseUrl: string | undefined;
  private lastLeaderAnnounceAt = 0;
  /** When another tab said it is opening the database; 0 once it has. */
  private otherTabOpeningAt = 0;
  private probingLeader = false;

  private async doInit(baseUrl?: string): Promise<void> {
    if (!this.workerUrl) {
      throw new Error(
        'ClientDbWorker requires a workerUrl. Pass the URL to client-db-worker.js.',
      );
    }

    // Web Locks and OPFS — the two browser APIs the local database depends on —
    // are only exposed in a *secure context*. Served over plain HTTP on a
    // non-localhost origin (e.g. a self-hosted `http://host.local:9883`
    // deployment), `navigator.locks` is `undefined`, so the leader election
    // below would throw an opaque `TypeError` and leave the ClientDb
    // half-initialized — the app then renders empty, unpersisted resources with
    // no explanation. Park cleanly in server-only mode instead, with an
    // actionable message, exactly like the ghost-leader degraded path below.
    if (typeof navigator === 'undefined' || !navigator.locks) {
      this.role = 'failed';
      this._unsupportedEnvironment = true;
      this._initError = new Error(
        'Local caching and offline support are disabled: this site is served ' +
          'over an insecure connection (plain HTTP on a non-localhost origin), ' +
          'where the browser withholds the Web Locks and OPFS APIs the local ' +
          'database needs. The app still works, reading directly from the ' +
          'server. To enable local caching and offline support, serve the app ' +
          'over HTTPS (or open it via localhost).',
      );
      console.info('[ClientDb]', this._initError.message);
      this.settleOpenWaiters(false);

      return;
    }

    // Engines without OPFS (WebKitGTK, which the Linux desktop app runs in,
    // and Ladybird) have no `navigator.storage.getDirectory`. The worker would
    // throw a TypeError out of wasm-bindgen glue ("undefined is not an object
    // (evaluating 'arg0.getDirectory')"), which reached Sentry as an uncaught
    // error, and the open would then be awaited as merely slow. It will never
    // happen, so settle into the server-only mode now, without spawning the
    // worker.
    if (!hasOpfs()) {
      this.role = 'failed';
      this._unsupportedEnvironment = true;
      this._initError = new Error(
        'Local caching and offline support are disabled: this browser has no ' +
          'local storage for a cache (OPFS). The app reads from the server ' +
          'directly.',
      );
      console.info(
        '[ClientDb] this browser has no local storage for a cache (OPFS); ' +
          'the app reads from the server directly',
      );
      this.settleOpenWaiters(false);

      return;
    }

    await this.openDatabase(baseUrl);
  }

  /** Become the leader or find one. Run once by `init`, and again each time
   *  the page comes back from the back/forward cache. */
  private async openDatabase(baseUrl: string | undefined): Promise<void> {
    // Leaving and `destroy()` close it, so it says whether this open is still
    // the current one. A follower has no `attempt` that could.
    const bc = new BroadcastChannel(this.rpcChannelName);
    this.bc = bc;
    bc.onmessage = (event: MessageEvent<BroadcastMessage>) =>
      this.handleBroadcast(event.data);

    if (this.opts.followerOnly) {
      await this.followLeader(bc);

      return;
    }

    // Bid for leadership. Normal queue request — callback fires when we own
    // the lock (immediately if no leader, or after the current one closes).
    this.requestLeaderLock(baseUrl, false);

    // Ping any existing leader so it can announce itself. The announce also
    // fires unprompted when a tab first becomes leader, so this is mainly for
    // the case where we open AFTER the leader announced.
    bc.postMessage({ type: 'leader-ping' } satisfies BroadcastMessage);

    // Wait briefly for: us-as-leader, an announce from a healthy leader, or
    // timeout. A timeout here means a ghost leader holds the
    // `navigator.locks` lease but isn't responding on the BC — its bundle
    // crashed, was HMR-killed, or its tab is background-throttled into
    // ignoring BC messages.
    const endElection = perfSpan('clientdb.election');
    const winner = await Promise.race([
      this.leadershipGained.then(() => 'leader' as const),
      this.leaderObserved.then(() => 'follower' as const),
      new Promise<'timeout'>(resolve =>
        setTimeout(() => resolve('timeout'), LEADER_ELECTION_WAIT_MS),
      ),
    ]);
    endElection({ winner });

    // The page left meanwhile: this open ended there. Whoever waits for it
    // waits for the one that follows when the page is back. Or this instance
    // was destroyed (agent switch / HMR teardown), which leaves no promise: it
    // must not park itself in 'failed' or surface an error the replacement
    // already resolved.
    if (this.bc !== bc) return this.initPromise ?? undefined;

    if (winner === 'timeout') {
      // Cold WASM startup can exceed the election window; when we hold the
      // lock, wait for our worker instead of reporting a false ghost leader.
      const stealing = !this.attempt;

      if (stealing) {
        // Forcibly take the lock from the ghost leader. The previous
        // callback gets aborted by the browser; we run `becomeLeader` from
        // this new callback.
        console.warn(
          `[ClientDb] no leader-announce in ${LEADER_ELECTION_WAIT_MS}ms; stealing OPFS lock from suspected ghost leader`,
        );
        this.requestLeaderLock(baseUrl, true);
      }

      // Wait for `becomeLeader` TO COMPLETION, whether it is running from the
      // steal callback or from the lock we already held — `leadershipGained`
      // only resolves after the worker's wasm import and OPFS open, which
      // legitimately takes several seconds on a cold dev server. The old cap
      // reused LEADER_ELECTION_WAIT_MS (2s) here and produced false
      // "reclaiming did not succeed" errors for steals that were succeeding,
      // just slowly. The wait ends early on success, on another tab winning,
      // or on a real init error (e.g. the ghost is a live throttled tab whose
      // worker still holds the OPFS file handle — a stolen Web Lock can't
      // take that).
      const stolen = await Promise.race([
        this.leadershipGained.then(() => 'stolen' as const),
        this.leaderObserved.then(() => 'follower' as const),
        (async () => {
          const deadline =
            Date.now() +
            (stealing ? STEAL_SETTLE_WAIT_MS : OWN_BOOT_SETTLE_WAIT_MS);

          while (Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 250));
            if (this._initError || this.bc !== bc)
              return 'open-failed' as const;
          }

          return 'still-stuck' as const;
        })(),
      ]);

      if (this.bc !== bc) return this.initPromise ?? undefined;

      if (stolen === 'open-failed') {
        // The steal took the lock but leader init failed — `_initError`
        // carries the real cause (usually the OPFS handle still held by a
        // live background tab). Surface that instead of a generic message.
        this.role = 'failed';
        this.noteIfHeld(this._initError);
        this.settleOpenWaiters(false);
        console.warn('[ClientDb]', this._initError?.message);

        return;
      }

      if (stolen === 'still-stuck') {
        // We stay recoverable either way: `becomeLeader` clears `_initError`
        // and flips the role back to 'leader' whenever it finishes, and a late
        // `leader-announce` flips us to follower.
        this.role = 'failed';
        // Parked, not dead: the message below says it recovers by itself, and
        // `whenOpen` callers are waiting for exactly that.
        this.openIsSlow = true;
        this.ownBootIsSlow = !stealing;
        this._initError = stealing
          ? // Either the engine ignored `steal` (the request queued behind the
            // ghost) or the steal callback hasn't run.
            databaseHeldError(
              'ClientDb is running without its local cache: another tab — or ' +
                'a leftover worker — on this site holds the local database, ' +
                'and reclaiming the lock did not succeed. The app works ' +
                'normally meanwhile (reading from the server directly), and ' +
                'recovers on its own when that tab closes. To recover now, ' +
                'close other tabs of this site and reload.',
            )
          : // Nothing else ever held the lock: we own it, and our own worker
            // has not finished its wasm import and OPFS open. Saying another
            // tab holds the database sends the reader after a cause that
            // cannot apply, which is how run 4686 read — 60 of these messages
            // and not one `stealing OPFS lock` warning beside them.
            new Error(
              'ClientDb is running without its local cache: its local ' +
                'database has not finished opening. The app works normally ' +
                'meanwhile (reading from the server directly), and starts ' +
                'using the cache as soon as the database is open.',
            );
        this.noteIfHeld(this._initError);
        // A slow worker we own is pending, not a storage failure.
        if (stealing) console.warn('[ClientDb]', this._initError.message);
        else console.info('[ClientDb]', this._initError.message);

        return;
      }
    }

    this.ready = true;
    this.openIsSlow = false;
    this.settleOpenWaiters(true);
  }

  /**
   * Ask for a leader again when we have none: a `followerOnly` instance that
   * booted before the leader answered would otherwise wait for the next
   * unprompted announce. The announce handler does the recovery.
   */
  reconnectLeader(): void {
    if (this.destroyed || this.role === 'leader') return;
    this.bc?.postMessage({ type: 'leader-ping' } satisfies BroadcastMessage);
  }

  /**
   * `followerOnly` init: ping for a leader and wait for its announce. Without
   * one, park in the same degraded state as a failed open; a leader that
   * announces later recovers it (see `leader-announce`).
   */
  private async followLeader(bc: BroadcastChannel): Promise<void> {
    bc.postMessage({ type: 'leader-ping' } satisfies BroadcastMessage);

    const winner = await Promise.race([
      this.leaderObserved.then(() => 'follower' as const),
      new Promise<'timeout'>(resolve =>
        setTimeout(() => resolve('timeout'), LEADER_ELECTION_WAIT_MS),
      ),
    ]);

    // The page left, or this instance was destroyed; see `openDatabase`.
    if (this.bc !== bc) return this.initPromise ?? undefined;

    if (winner === 'timeout') {
      this.role = 'failed';
      this.openIsSlow = true;
      this._initError = new Error(
        'ClientDb is running without its local cache: no tab leads the local ' +
          'database yet. The app works normally meanwhile (reading from the ' +
          'server directly).',
      );
      console.info('[ClientDb]', this._initError.message);

      return;
    }

    this.ready = true;
    this.openIsSlow = false;
    this.settleOpenWaiters(true);
  }

  /**
   * Bid for the db-scoped leader lock. Detached from the await chain: the
   * lock is held until `attempt.release()` or until another tab steals it.
   * `steal: true` forcibly takes it from a leader that does not answer.
   *
   * At most one request is queued and at most one attempt runs. A queued
   * request stays queued while we steal, and is then our bid for when we lose
   * the lock again.
   */
  private requestLeaderLock(baseUrl: string | undefined, steal: boolean): void {
    if (this.opts.followerOnly || this.destroyed || this.workerMissing) return;
    if (steal ? this.attempt : this.leaderLockAbort) return;

    let release!: () => void;
    const released = new Promise<void>(resolve => {
      release = resolve;
    });
    const attempt: LeaderAttempt = { release };
    const abort = new AbortController();

    if (steal) this.attempt = attempt;
    else this.leaderLockAbort = abort;

    // Whether we still want the lock we asked for and were not granted yet. An
    // abort can come too late for the browser, and a steal cannot be aborted.
    const isWanted = () =>
      steal ? this.attempt === attempt : this.leaderLockAbort === abort;

    // `steal` and `signal` are mutually exclusive in the Web Locks spec.
    const opts: LockOptions = steal
      ? { mode: 'exclusive', steal: true }
      : { mode: 'exclusive', signal: abort.signal };

    void navigator.locks
      .request(this.leaderLockName, opts, async () => {
        // Returning gives the lock back. The page left just before the grant,
        // say: holding it would block the next page.
        if (!isWanted()) return;
        if (!steal) this.leaderLockAbort = null;
        // A steal of ours that is still under way gets it next.
        if (this.attempt && this.attempt !== attempt) return;

        this.attempt = attempt;
        this.bc?.postMessage({
          type: 'leader-opening',
        } satisfies BroadcastMessage);
        this.becomeLeader(baseUrl).catch(e => this.openFailed(attempt, e));

        await released;
      })
      .catch(e => {
        if (e instanceof DOMException && e.name === 'AbortError') {
          // Another tab stole the lock to open the database itself, and the
          // lock alone does not let it: our worker's sync access handle keeps
          // the file locked until the worker goes away. Keeping it left both
          // tabs broken, the thief with "NoModificationAllowedError"
          // (Firefox) and us leading a lock we no longer hold.
          // Otherwise leaving or `destroy()` ended it.
          if (this.attempt === attempt) this.yieldLeadership(baseUrl);

          return;
        }

        if (!isWanted()) return;

        // The browser refused the request itself.
        if (steal) this.attempt = null;
        else this.leaderLockAbort = null;

        if (!this.worker) {
          this._initError = asInitError(e);
          this.settleLeaderTimeout(false);
        }
      });
  }

  private noteIfHeld(error: Error | undefined): void {
    if (error?.name === DATABASE_HELD_ERROR_NAME) this.setBlocked(true);
  }

  /** Go on without a local database, until a leader announces itself. */
  private park(error: Error): void {
    this._initError = error;
    this.noteIfHeld(error);
    this.role = 'failed';
    this.openIsSlow = false;
    this.ready = false;
    this.settleOpenWaiters(false);

    for (const [id, pending] of this.pending) {
      if (!pending.onLeaderChanged) continue;
      this.pending.delete(id);
      pending.reject(error);
    }

    this.settleLeaderTimeout(false);
  }

  /** The database could not be opened. Does nothing when the attempt was lost
   *  or destroyed meanwhile: whatever ended it has cleaned up. */
  private openFailed(attempt: LeaderAttempt, e: unknown): void {
    if (this.attempt !== attempt) return;

    this.worker?.terminate();
    this.worker = null;
    this.park(asInitError(e));
    // Let another tab try.
    this.attempt = null;
    attempt.release();
  }

  /**
   * Give the database up after another tab stole the leader lock, also when
   * we were still opening it. Terminating the worker closes its OPFS handle,
   * which is what the new leader's open is waiting for (it retries for a few
   * seconds). This tab carries on as a follower and queues for the lock
   * again, so it takes over when the new leader closes, or at once if the new
   * leader's open fails after all. Calls waiting on a leader keep waiting:
   * the new leader's announcement replays them.
   */
  private yieldLeadership(baseUrl: string | undefined): void {
    console.warn(
      '[ClientDb] another tab took over the local database; this tab now uses it through that tab',
    );
    const worker = this.worker;
    worker?.terminate();
    this.worker = null;
    this.attempt = null;
    this.respawning = null;

    if (this.role === 'leader') {
      this.role = 'follower';
      // Unknown until the new leader announces itself.
      this.observedLeader = undefined;
    }

    // Calls our own worker was answering died with it. Their caller decides
    // (`sendAsLeader`, `rpc-req`).
    if (worker) this.failCallsOf(worker, new LeaderLostError());

    this.requestLeaderLock(baseUrl, false);
  }

  private failCallsOf(worker: Worker, error: Error): void {
    for (const [id, pending] of this.pending) {
      if (pending.worker !== worker) continue;
      this.pending.delete(id);
      pending.reject(error);
    }
  }

  /**
   * The page goes into the back/forward cache. In WebKit the browser then
   * frees the leader lock, but the frozen worker keeps the database file: the
   * next page got the lock and could not open the file until the app
   * restarted. So the database is given up here, by a leader and a follower
   * alike, and opened again in `returnToDatabase`. Calls made meanwhile, and
   * unanswered ones that are safe to repeat, wait for that through
   * `initPromise`.
   *
   * Nothing after this handler can count on the page running. The lock is
   * therefore released now, before the worker is done: a next page that opens
   * the file too early retries for a few seconds, while a lock held by a
   * frozen page would have to be stolen.
   *
   * The worker freezes along with the page, possibly before it gets to a
   * message sent here. Ending it does not depend on that, so that is what
   * happens whenever it has nothing left to write; `flushBeforeLeaving` makes
   * that the usual case.
   */
  private leaveDatabase(): void {
    // No channel: destroyed, already away, or there is no database to open.
    if (!this.bc) return;

    this.flushPendingPuts();

    const worker = this.worker;
    // While it is still opening the file it holds no writes of this page: they
    // wait for the open.
    const mayHoldWrites =
      this.role === 'leader' &&
      !this.respawning &&
      !(worker && this.workerIsIdle(worker));

    if (worker && mayHoldWrites) {
      // Behind everything the worker still has to do. Its answers to calls in
      // flight still count: a write it stored is stored.
      const closed = this.sendToWorker({ type: 'release' });

      for (const pending of this.pending.values()) {
        // Time spent in the cache is not time a call took.
        if (pending.worker === worker) pending.sentAt = undefined;
      }

      this.closingWorkers.add(worker);
      const end = () => this.endWorker(worker, new LeaderLostError());
      closed.then(end, end);
    }

    // Chrome drops a cached page that is sent a message, and any page of this
    // site sends one when it opens the database.
    this.bc.close();
    this.bc = null;
    this.observedLeader = undefined;

    // Without an `attempt` nothing that is still opening the database can go
    // on, and a lock granted or stolen from here on is not ours.
    this.attempt?.release();
    this.attempt = null;
    this.leaderLockAbort?.abort();
    this.leaderLockAbort = null;

    this.worker = null;
    this.respawning = null;
    this.role = 'initializing';
    this.ready = false;
    this.openIsSlow = false;
    this.ownBootIsSlow = false;
    this.workerMissing = undefined;
    this._initError = undefined;
    this.initPromise = new Promise<void>(resolve => {
      this.onReturned = resolve;
    });
    this.resetElection();

    if (worker && !mayHoldWrites) this.endWorker(worker, new LeaderLostError());

    // Time spent in the cache says nothing about whether the leader answers.
    clearTimeout(this.leaderTimeout?.timer);
    this.leaderTimeout = null;
    // The same for calls to another tab, whose answers no longer reach us.
    this.resumeAfterLeaderChange();
  }

  private workerIsIdle(worker: Worker): boolean {
    return (
      this.workerIsClean &&
      ![...this.pending.values()].some(pending => pending.worker === worker)
    );
  }

  /** The page may be about to leave. Have the worker write what it holds while
   *  both still run; see `leaveDatabase`. */
  private flushBeforeLeaving(): void {
    this.flushPendingPuts();

    if (this.role !== 'leader' || !this.worker) return;
    if (!this.workerIsIdle(this.worker)) void this.flush().catch(() => {});
  }

  /** The page is back: open the database again, or follow the tab that has it. */
  private returnToDatabase(): void {
    if (!this.onReturned) return;

    this.limitClosingWorkers();
    this.onReturned(this.openDatabase(this.baseUrl));
    this.onReturned = null;
  }

  /** A worker that never answers its `release` (killed while the page was
   *  frozen, say) must not leave its calls waiting, nor keep the file. */
  private limitClosingWorkers(): void {
    for (const worker of this.closingWorkers) {
      setTimeout(
        () => this.endWorker(worker, new LeaderLostError()),
        RELEASE_WAIT_MS,
      );
    }
  }

  private endWorker(worker: Worker, error: Error): void {
    this.closingWorkers.delete(worker);
    worker.terminate();
    this.failCallsOf(worker, error);
  }

  /**
   * The worker's WASM trapped (a Rust panic or abort). That instance is
   * poisoned: a trap inside an async WASM call never settles its promise, so
   * the worker's serialized queue waits on it forever and every later request
   * goes unanswered, and lock or borrow state held at the trap stays held.
   * Fail what it was answering and start a fresh worker on the same file,
   * which keeps the leader lock. A worker that keeps trapping is given up.
   */
  private onWorkerTrap(reason: string, baseUrl: string | undefined): void {
    const trapped = this.worker;

    if (!trapped) return;

    trapped.onmessage = null;
    trapped.onerror = null;
    trapped.terminate();
    this.worker = null;
    // The panic behind the trap, so the error that reaches the callers (and
    // the followers, and Sentry) says where the WASM panicked.
    const panic = this.workerPanic;
    this.workerPanic = undefined;
    const error = new Error(
      `ClientDb worker crashed: ${reason}${panic ? ` (${panic})` : ''}`,
    );

    this.failCallsOf(trapped, error);

    // Still opening: the rejected `init` takes the ordinary failure path.
    if (this.role !== 'leader' || this.destroyed) return;

    const attempt = this.attempt;

    const giveUp = (e: unknown) => {
      // Given up or destroyed while restarting: already cleaned up.
      if (this.attempt !== attempt) return;
      this.respawning = null;
      this._initError = asInitError(e);
      this.role = 'failed';
      this.ready = false;
      // Let another tab try to open the database.
      this.attempt = null;
      attempt?.release();
    };

    if (++this.workerRestarts > MAX_WORKER_RESTARTS) {
      giveUp(error);

      return;
    }

    console.warn('[ClientDb] the local database worker crashed; restarting it');
    const respawning = this.becomeLeader(baseUrl).then(
      () => {
        this.respawning = null;
      },
      e => {
        // This one crashed as well and is being replaced: the lock is needed.
        if (this.respawning === respawning) giveUp(e);
      },
    );
    this.respawning = respawning;
  }

  /**
   * Called when we are granted the lock, and again to replace a worker that
   * trapped. Spawn the worker, init WASM, take ownership of OPFS, and start
   * serving follower RPCs. Rejects when its worker was taken away meanwhile.
   */
  private async becomeLeader(baseUrl?: string): Promise<void> {
    const endSpawn = perfSpan('clientdb.workerSpawn');
    const worker = new Worker(this.workerUrl, { type: 'module' });
    this.worker = worker;
    this.workerIsClean = false;
    endSpawn();

    this.workerPanic = undefined;
    let answered = false;
    let loadError: Error | undefined;

    worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      answered = true;

      if ((event.data as { type: string }).type === 'wasm-panic') {
        // Sent by the worker's panic hook just before its WASM traps. The
        // trap itself says only `unreachable executed`.
        this.workerPanic = String(
          (event.data as unknown as { message: unknown }).message,
        );
        console.error(
          '[ClientDb] the local database worker panicked:',
          this.workerPanic,
        );

        return;
      }

      if ((event.data as { type: string }).type === 'migration-progress') {
        const { done, total, finished, phase } =
          event.data as unknown as IndexMigrationProgress;
        publishIndexMigration({ done, total, finished, phase });

        return;
      }

      if (this.worker === worker) {
        this.workerIsClean =
          (event.data as { type: string }).type === 'flushed' ||
          event.data.clean === true;
      }

      const { id, type, ...rest } = event.data;
      const pending = this.pending.get(String(id));
      if (!pending) return;
      this.pending.delete(String(id));
      recordWorkerTiming(pending, event.data);

      // The worker is FIFO. A completed earlier request proves that a read
      // waiting behind it is advancing, even if the whole queue takes more
      // than ten seconds. Later or unknown replies prove nothing about a
      // lost read, so they cannot keep its watchdog alive.
      for (const [queuedId, queued] of this.pending) {
        if (Number(queuedId) > Number(id) && queued.worker === worker)
          queued.onQueueProgress?.();
      }

      if (type === 'error') {
        pending.reject(new Error((rest as { message: string }).message));
      } else {
        pending.resolve((rest as { data?: unknown }).data);
      }
    };

    worker.onerror = (event: ErrorEvent) => {
      console.error('[ClientDb Worker Error]', event.message);

      // An error thrown in the worker has a message; a script that cannot be
      // loaded has none, and such a worker never answers. A tab from before a
      // deploy asks for a file the server no longer has. Waiting for it kept
      // the lock, and the tabs took the database from each other in turn.
      if (!answered && !event.message) {
        loadError = new Error(
          'The local database could not start, because its script did not ' +
            'load. The app may have been updated since this tab was opened. ' +
            'Reload the page to use the local database again.',
        );

        if (this.worker === worker) {
          this.workerMissing = loadError;
          // Our bid from before we stole the lock would be next in line.
          this.leaderLockAbort?.abort();
          this.leaderLockAbort = null;
        }

        this.failCallsOf(worker, loadError);

        return;
      }

      if (/RuntimeError/.test(event.message ?? '')) {
        if (this.worker === worker) this.onWorkerTrap(event.message, baseUrl);
        // It trapped while closing; there is nothing to restart.
        else this.endWorker(worker, new LeaderLostError());
      }
    };

    const endWorkerInit = perfSpan('clientdb.workerInit');
    const wasmModule = await this.opts.wasmModule?.catch(() => undefined);
    if (loadError) throw loadError;
    // `this.worker` may be gone, or a later attempt's.
    if (this.worker !== worker)
      throw new Error('ClientDb worker not initialized');
    const timings = (await this.sendToWorker({
      type: 'init',
      wasmUrl: this.wasmUrl,
      wasmModule,
      baseUrl,
      dbName: this.opts.dbName,
      dbKey: this.opts.dbKey,
      migrateLegacy: this.opts.migrateLegacy,
      discardUndecryptable: this.opts.discardUndecryptable,
      // A worker has no `localStorage`, so the page reads the unhosted drives
      // for it. Unreadable counts as none: the chat migration then writes no
      // pages and only drops cached messages that already have their entry.
      unhostedDrives: readStoredUnhostedDrives(),
    })) as ClientDbInitTimings | undefined;
    endWorkerInit(timings);
    if (this.worker !== worker)
      throw new Error('ClientDb worker not initialized');

    // Fold the worker-side WASM/OPFS boot (otherwise invisible to the
    // main-thread trace) into `__atomicPerf` as discrete marks.
    if (timings) {
      perfMark('clientdb.wasm.import', { ms: timings.wasmImportMs });
      perfMark('clientdb.wasm.instantiate', { ms: timings.wasmInstantiateMs });
      perfMark('clientdb.opfs.dbOpen', { ms: timings.dbOpenMs });
    }

    this.role = 'leader';
    // Recover from a prior `'failed'` (leadership-timeout) state if the lock
    // finally became acquirable: clear the init error, mark ready, and let
    // `waitForReady` resolve true on subsequent calls.
    this._initError = undefined;
    this.ready = true;
    this.openIsSlow = false;
    this.setBlocked(false);
    this.settleOpenWaiters(true);
    this.onBecameLeader();
    this.settleLeaderTimeout(true);
    this.observedLeader = this.tabId;
    this.bc?.postMessage({
      type: 'leader-announce',
      tabId: this.tabId,
    } satisfies BroadcastMessage);
    this.resumeAfterLeaderChange();
  }

  private resumeAfterLeaderChange(): void {
    // Snapshot first: retrying adds new pending entries, which must not be
    // visited again during this same handoff.
    for (const pending of [...this.pending.values()]) {
      pending.onLeaderChanged?.();
    }
  }

  private handleBroadcast(msg: BroadcastMessage): void {
    switch (msg.type) {
      case 'leader-ping':
        if (this.role === 'leader') {
          this.bc?.postMessage({
            type: 'leader-announce',
            tabId: this.tabId,
          } satisfies BroadcastMessage);
        }

        break;

      case 'leader-opening':
        this.otherTabOpeningAt = Date.now();
        // Calls to the old leader are lost, even if it is the old leader that
        // gets the database back: the next announcement replays them.
        this.observedLeader = undefined;
        break;

      case 'leader-announce':
        this.lastLeaderAnnounceAt = Date.now();

        if (this.role !== 'leader') {
          // Recover from a prior `'failed'` state if a leader finally
          // announces itself (the stale tab woke up, or a fresh tab took
          // leadership). Clearing initError + ready=true lets cached
          // `waitForReady` callers proceed.
          if (this.role === 'failed') {
            this._initError = undefined;
            this.ready = true;
            this.openIsSlow = false;
            this.setBlocked(false);
            this.settleOpenWaiters(true);
          }

          this.role = 'follower';
          this.onObservedLeader();

          // Older deployed tabs do not include a tab id. Remain compatible,
          // but only replay after a positively identified replacement.
          if (msg.tabId && msg.tabId !== this.observedLeader) {
            this.observedLeader = msg.tabId;
            this.otherTabOpeningAt = 0;
            this.setBlocked(false);
            this.settleLeaderTimeout(true);
            this.resumeAfterLeaderChange();
          }
        }

        break;

      case 'rpc-req': {
        if (this.role !== 'leader') return;
        // A follower sent us a DB call. Forward to our worker and broadcast
        // the result back keyed by the requester's tab id.
        // Not after the page left: the follower repeats the call by itself,
        // and what comes back later is not about its new one.
        const { bc } = this;

        const answer = (response: BroadcastMessage) => {
          if (this.bc === bc) bc?.postMessage(response);
        };

        this.sendToWorker(msg.payload, restarting => {
          answer({
            type: 'rpc-progress',
            restarting,
            fromTab: this.tabId,
            toTab: msg.fromTab,
            id: msg.id,
          });
        }).then(
          data => {
            answer({
              type: 'rpc-res',
              toTab: msg.fromTab,
              id: msg.id,
              ok: true,
              data,
            });
          },
          err => {
            // The new leader's announcement makes the follower replay or
            // reject this call by its own rule.
            if (err instanceof LeaderLostError) return;
            answer({
              type: 'rpc-res',
              toTab: msg.fromTab,
              id: msg.id,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          },
        );

        break;
      }

      case 'rpc-progress':
        if (
          this.role === 'follower' &&
          msg.toTab === this.tabId &&
          msg.fromTab === this.observedLeader
        ) {
          this.pending.get(msg.id)?.onQueueProgress?.(msg.restarting);
        }

        break;

      case 'rpc-res':
        if (msg.toTab !== this.tabId) return;
        if (msg.ok) this.setBlocked(false);

        {
          const pending = this.pending.get(msg.id);
          if (!pending) return;
          this.pending.delete(msg.id);
          if (msg.ok) pending.resolve(msg.data);
          else pending.reject(new Error(msg.error));
        }

        break;
    }
  }

  /* ------------------------------- Public API ------------------------------ */

  /** Send one RPC method of {@link ClientDbRpc}; its request fields and result
   *  are typed from that list. */
  private call<K extends RpcType>(
    type: K,
    ...req: keyof RpcReq<K> extends never ? [] : [RpcReq<K>]
  ): Promise<RpcRes<K>> {
    return this.send({ type, ...(req[0] as object) }) as Promise<RpcRes<K>>;
  }

  async getResource(subject: string): Promise<string | null> {
    return (await this.call('getResource', { subject })) ?? null;
  }

  /**
   * Combined cold-load fetch: returns both the resource's JSON-AD and
   * its Loro snapshot in a single worker round-trip. Halves the
   * postMessage traffic for the cold-load path (every mounted
   * `useResource` calls `fetchResourceWithLocalFallback`, which used to
   * do two sequential `await`s here).
   */
  async getResourceWithSnapshot(
    subject: string,
  ): Promise<{ jsonAd: string | null; snapshot: Uint8Array | null }> {
    return (
      (await this.call('getResourceWithSnapshot', { subject })) ?? {
        jsonAd: null,
        snapshot: null,
      }
    );
  }

  /** Every subject in one worker round trip, in order; see the worker. */
  async getResourcesWithSnapshots(
    subjects: string[],
  ): Promise<Array<{ jsonAd: string | null; snapshot: Uint8Array | null }>> {
    if (subjects.length === 0) return [];

    return (
      (await this.call('getResourcesWithSnapshots', { subjects })) ??
      subjects.map(() => ({ jsonAd: null, snapshot: null }))
    );
  }

  putResource(jsonAd: string): Promise<void> {
    return this.call('putResource', { jsonAd });
  }

  /**
   * Write the JSON-AD index entry and optional Loro snapshot in one worker
   * message, then flush before acknowledging. Rejects if durability fails;
   * callers must not follow this with a separate flush RPC, which could race
   * an identity handoff closing the worker.
   */
  putResourceWithSnapshot(
    subject: string,
    jsonAd: string,
    snapshot?: Uint8Array,
    outbox?: ClientDbOutboxWrite,
  ): Promise<void> {
    return this.queuePut('putResourceWithSnapshot', {
      jsonAd,
      snapshot,
      outbox,
    });
  }

  /**
   * Persist `subject` from its Loro snapshot alone: the WASM side derives the
   * row and the indexes from that doc, in one transaction, then flushes like
   * {@link putResourceWithSnapshot}. `lastCommit` is the one value no doc
   * holds (it is derived from the newest envelope). Rejects when the snapshot
   * does not import; there is no fallback to a JSON-AD row. `replace`: see
   * {@link ClientDbRow}.
   */
  putLoroSnapshot(
    subject: string,
    snapshot: Uint8Array,
    lastCommit?: string,
    outbox?: ClientDbOutboxWrite,
    replace?: boolean,
  ): Promise<void> {
    return this.queuePut('putLoroSnapshot', {
      subject,
      snapshot,
      lastCommit,
      outbox,
      replace,
    });
  }

  // Writes made in the same tick leave as one message: a chunk of pushed
  // resources is applied in a loop, and one transaction per resource made a
  // 1200-folder first sync keep the worker busy for minutes. Writes made
  // while one is being flushed to disk leave together when that is done: each
  // flush takes the worker tens of milliseconds, whatever it holds. A page that
  // is hidden or leaving may be gone by then, and what it holds with it, so its
  // writes do not wait for that.
  private queuePut<K extends SnapshotPut>(
    type: K,
    item: RpcReq<K>,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.pendingPuts.push({ type, item, resolve, reject });

      if (
        this.pendingPuts.length === 1 &&
        (this.putsInFlight === 0 || this.pageMayGo())
      ) {
        queueMicrotask(() => this.flushPendingPuts());
      }
    });
  }

  /** Set from `pagehide` until the page comes back (`pageshow`). */
  private pageLeft = false;

  private pageMayGo(): boolean {
    return (
      this.pageLeft ||
      (typeof document !== 'undefined' && document.visibilityState === 'hidden')
    );
  }

  private onPageChange = (event: Event): void => {
    if (event.type === 'beforeunload') {
      this.flushBeforeLeaving();

      return;
    }

    if (event.type !== 'visibilitychange')
      this.pageLeft = event.type === 'pagehide';
    if (this.pageMayGo()) this.flushPendingPuts();

    if (event.type === 'pageshow') {
      this.returnToDatabase();
    } else if (
      event.type === 'pagehide' &&
      (event as PageTransitionEvent).persisted
    ) {
      this.leaveDatabase();
    }
  };

  /** Neither exists in Node, and a worker has no document. */
  private watchPage(watch: boolean): void {
    const method = watch ? 'addEventListener' : 'removeEventListener';
    if (typeof document !== 'undefined')
      document[method]?.('visibilitychange', this.onPageChange);
    globalThis[method]?.('beforeunload', this.onPageChange);
    globalThis[method]?.('pagehide', this.onPageChange);
    globalThis[method]?.('pageshow', this.onPageChange);
  }

  private pendingPuts: PendingPut[] = [];
  /** Messages with writes that the worker has not acknowledged yet. */
  private putsInFlight = 0;

  /** Send the writes queued by {@link putResourceWithSnapshot} and
   *  {@link putLoroSnapshot}. Called before any other message too, so the
   *  worker sees them in the order they were made: a run of one kind is one
   *  message, and the runs go out in order. */
  private flushPendingPuts(): void {
    const batch = this.pendingPuts;

    if (batch.length === 0) return;

    this.pendingPuts = [];

    for (let start = 0; start < batch.length; ) {
      const { type, item } = batch[start];
      let end = start + 1;
      while (end < batch.length && batch[end].type === type) end++;

      // Only payloads cross the worker or tab boundary. Every caller in
      // this run waits for the same flush, including when it fails. An item
      // the database refuses fails its own caller only (`BatchErrors`).
      const run = batch.slice(start, end);
      const message =
        run.length === 1
          ? { type, ...item }
          : {
              type: batchPut[type],
              items: run.map(put => put.item),
              perItem: true,
            };
      this.putsInFlight++;
      this.send(message)
        .then(
          errors =>
            run.forEach((put, i) => {
              const error = Array.isArray(errors) ? errors[i] : undefined;
              if (typeof error === 'string') put.reject(new Error(error));
              else put.resolve();
            }),
          e => run.forEach(put => put.reject(e)),
        )
        .finally(() => {
          this.putsInFlight--;
          if (this.putsInFlight === 0) this.flushPendingPuts();
        });
      start = end;
    }
  }

  /** The outbox rows stored for `agent`: one JSON value per subject. */
  async outboxEntries(agent: string): Promise<string[]> {
    return (await this.call('outboxEntries', { agent })) ?? [];
  }

  /**
   * Store and remove outbox rows in one write. With `durable`, resolves only
   * once the write is flushed to disk; otherwise the worker's periodic flush
   * persists it within a second.
   */
  outboxWrite(write: ClientDbOutboxWrite, durable: boolean): Promise<void> {
    return this.call('outboxWrite', { ...write, durable });
  }

  /** Put many resources in a single worker round-trip. The worker
   *  processes them in order — caller-side ordering is preserved — but
   *  the postMessage overhead amortises to ~one round-trip total
   *  instead of N. Used by the bootstrap seed loop (70 properties
   *  used to mean 70 sequential round-trips). */
  async putResources(jsonAds: string[]): Promise<void> {
    if (jsonAds.length === 0) return;
    await this.call('putResources', { jsonAds });
  }

  createPeerSession(
    drive: string,
    expectedPeer: string | undefined,
    challenge: string,
    ownAgent?: string,
  ): Promise<number> {
    return this.call('createPeerSession', {
      drive,
      expectedPeer,
      challenge,
      ownAgent,
    });
  }

  handlePeerFrame(session: number, frame: Uint8Array) {
    return this.call('handlePeerFrame', { session, frame });
  }

  canSendPeerFrame(session: number, subject: string): Promise<boolean> {
    return this.call('canSendPeerFrame', { session, subject });
  }

  /** Whether to send this peer the version vectors of the drive now. Counts the
   * writes of every tab, as they all go through this database. */
  peerReconcileDue(session: number): Promise<boolean> {
    return this.call('peerReconcileDue', { session });
  }

  closePeerSession(session: number): Promise<void> {
    return this.call('closePeerSession', { session });
  }

  applyPeerCommit(commitJsonAd: string): Promise<void> {
    return this.call('applyPeerCommit', { commitJsonAd });
  }

  applyCommit(commitJsonAd: string): Promise<void> {
    return this.call('applyCommit', { commitJsonAd });
  }

  /** `destroyedAt` (Unix ms) only matters for a slot, see `slot.ts`. */
  removeResource(subject: string, destroyedAt?: number): Promise<void> {
    return this.call('removeResource', { subject, destroyedAt });
  }

  query(opts: ClientDbQueryOpts = {}): Promise<ClientDbQueryResult> {
    return this.call('query', opts);
  }

  async search(
    query: string,
    {
      onIncomplete,
      ...opts
    }: Omit<RpcReq<'search'>, 'query' | 'withStatus'> &
      Pick<SearchOpts, 'onIncomplete'> = {},
  ): Promise<string[]> {
    return readLocalSearchAnswer(
      await this.call('search', { query, ...opts, withStatus: true }),
      onIncomplete,
    );
  }

  allSubjects(): Promise<string[]> {
    return this.call('allSubjects');
  }

  populate(): Promise<void> {
    return this.call('populate');
  }

  /**
   * Persist everything written so far, and resolve once it is durable.
   *
   * Writes commit without fsync for throughput and are only persisted by a
   * later Immediate commit, which the worker otherwise schedules on a 1s
   * tick. Anything that would lose un-persisted writes — a reload, going
   * offline — has no way to know whether that tick has landed. This is that
   * signal.
   */
  flush(): Promise<void> {
    return this.call('flush');
  }

  exportAllResources(): Promise<string> {
    return this.call('exportAllResources');
  }

  importAllResources(jsonArray: string): Promise<number> {
    return this.call('importAllResources', { jsonArray });
  }

  async getLoroSnapshot(subject: string): Promise<Uint8Array | null> {
    return (await this.call('getLoroSnapshot', { subject })) ?? null;
  }

  /** The retained signed envelopes (commit JSON-AD) per subject, to ride
   *  along a `SYNC_PUSH`. Empty when the WASM build predates the accessor. */
  async envelopesFor(subjects: string[]): Promise<Record<string, string[]>> {
    if (subjects.length === 0) return {};

    try {
      return JSON.parse(await this.call('envelopesFor', { subjects }));
    } catch {
      return {};
    }
  }

  /** Keep envelopes that arrived with a `SYNC_PUSH`; each is verified in
   *  WASM before it is stored. Resolves to how many were kept. */
  async importEnvelopes(
    envelopes: Array<{ subject: string; json: string }>,
  ): Promise<number> {
    if (envelopes.length === 0) return 0;

    try {
      const r = await this.call('importEnvelopes', {
        envelopes: JSON.stringify(envelopes),
      });

      return typeof r === 'number' ? r : 0;
    } catch {
      return 0;
    }
  }

  /** Who signed `subject`'s history, from the envelopes this client applied
   *  itself (`atomic_lib::envelopes`). Null when the WASM build predates the
   *  accessor or the worker is unavailable. */
  async historyAttribution(
    subject: string,
  ): Promise<HistoryAttribution | null> {
    try {
      return parseHistoryAttribution(
        await this.call('historyAttribution', { subject }),
      );
    } catch {
      return null;
    }
  }

  /** A Table and its rows as CSV, made from this database by the same
   *  exporter as the server's `/export` (`atomic_lib::export`). */
  exportCsv(
    subject: string,
    displayRefsAsName: boolean,
  ): Promise<ClientDbCsvExport> {
    return this.call('exportCsv', { subject, displayRefsAsName });
  }

  putBlob(hash: Uint8Array, data: Uint8Array): Promise<void> {
    return this.call('putBlob', { hash, data });
  }

  async getBlob(hash: Uint8Array): Promise<Uint8Array | null> {
    return (await this.call('getBlob', { hash })) ?? null;
  }

  blake3Hash(data: Uint8Array): Promise<Uint8Array> {
    return this.call('blake3Hash', { data });
  }

  async getAllVersionVectors(): Promise<Vectors> {
    return versionVectorRecords(await this.call('getAllVersionVectors'));
  }

  /** Version vectors for one drive's resources only (parent-index walk),
   *  instead of every resource in every drive. */
  async getVersionVectorsForDrive(drive: string): Promise<Vectors> {
    return versionVectorRecords(
      await this.call('getVersionVectorsForDrive', { drive }),
    );
  }

  /** Merge and persist pulled resource states inside the worker, without
   *  building them in this thread. */
  applyStateUpdates(subjects: string[], states: Uint8Array[]): Promise<number> {
    return this.call('applyStateUpdates', { subjects, states });
  }

  /** Add search entries for up to `limit` resources stored without them.
   *  Resolves to how many were done; 0 means nothing is left. */
  indexPendingSearch(limit: number): Promise<number> {
    return this.call('indexPendingSearch', { limit });
  }

  driveSchemaFrames(drive: string) {
    return this.call('driveSchemaFrames', { drive });
  }

  cacheDriveSchema(payload: Uint8Array) {
    return this.call('cacheDriveSchema', { payload });
  }

  /** Verify and keep the key log of an agent, from an `AGENT_LOG` frame. */
  receiveAgentLog(payload: Uint8Array) {
    return this.call('receiveAgentLog', { payload });
  }

  cachedPropertyIdentity(subject: string) {
    return this.call('cachedPropertyIdentity', { subject });
  }

  /** The subjects of one drive, without reading any snapshot. */
  getDriveSubjects(drive: string): Promise<string[]> {
    return this.call('getDriveSubjects', { drive });
  }

  /** Runs a script in the agent shell on this database; see `runShell`. */
  sh(run: ClientDbShellRun): Promise<string> {
    return this.call('sh', run);
  }

  /** Version vectors of exactly these subjects. A big drive is read in slices
   *  of these, so reads queued on the same database worker run between the
   *  slices instead of behind one long scan. */
  async getVersionVectorsForSubjects(subjects: string[]): Promise<Vectors> {
    return versionVectorRecords(
      await this.call('getVersionVectorsForSubjects', { subjects }),
    );
  }

  /**
   * Seal this drive's history into one Cloud Vault object.
   *
   * Resolves to `null` when nothing has changed since this lane's cursor, so a
   * periodic backup skips the upload rather than storing an object every tick.
   * Since incremental cursors landed that is the ordinary outcome for an idle
   * device rather than a rare one.
   *
   * `kind` says whether this pass produced an incremental `'pack'` or a
   * self-sufficient `'checkpoint'`. The cadence is decided in Rust so every
   * host agrees, but the caller must read it: a checkpoint uploads under a
   * different object kind and has to be published afterwards.
   *
   * The bytes come back already encrypted — the caller uploads ciphertext and
   * never sees drive contents. See `helpers/managed/vault.ts` for the
   * control-plane half.
   */
  async vaultExport(
    driveSubject: string,
    key: Uint8Array,
    keyEpoch: number,
    drivePseudonym: string,
    devicePubkey: string,
    segment: number,
    checkpointN: number,
    driveHasCheckpoint: boolean,
    observedLanes: Record<string, number>,
    currentStateOnly = false,
    maxObjectParts?: number,
  ): Promise<VaultExportResult | null> {
    return (
      (await this.call('vaultExport', {
        driveSubject,
        key,
        keyEpoch,
        drivePseudonym,
        devicePubkey,
        segment,
        checkpointN,
        driveHasCheckpoint,
        observedLanes,
        currentStateOnly,
        maxObjectParts,
      })) ?? null
    );
  }

  /**
   * One part of an object a {@link vaultExport} cut into parts, sealed.
   * Handed over once; the database keeps no copy.
   */
  vaultExportPart(objectKey: string): Promise<Uint8Array> {
    return this.call('vaultExportPart', { objectKey });
  }

  /**
   * Drop what is left of the parts of the export whose head is at
   * `objectKey`. Exports of other drives keep theirs.
   */
  vaultExportClose(objectKey: string): Promise<void> {
    return this.call('vaultExportClose', { objectKey });
  }

  /**
   * Merge downloaded Cloud Vault objects into this store.
   *
   * Pass everything the vault holds. The importer plans its own order from the
   * newest checkpoint's coverage and observed maps — a checkpoint's tombstone
   * has to win over an older segment that still holds the resource, and a
   * segment written *after* the checkpoint has to win over the checkpoint. That
   * decision lives in `plan_restore` (`lib/src/vault/sync.rs`) rather than
   * being duplicated in every host's JS.
   *
   * `driveSubject` is the drive being restored. With it, entries and deletions
   * for subjects outside that drive are left out and counted as `outOfScope`;
   * pass it whenever the drive is known.
   */
  vaultImport(
    key: Uint8Array,
    keyEpoch: number,
    drivePseudonym: string,
    devicePubkey: string,
    objects: { objectKey: string; sealed: Uint8Array }[],
    driveSubject?: string,
  ): Promise<VaultImportSummary> {
    return this.call('vaultImport', {
      key,
      keyEpoch,
      drivePseudonym,
      devicePubkey,
      objects,
      driveSubject,
    });
  }

  /**
   * The lane to pull, export and import under. `laneHeads` is the control
   * plane's `{lane: newest segment}` map. The database keeps the lane and
   * takes a new one when somebody else wrote it, such as a copy of this
   * profile on another computer. Ask before every pass, with heads read after
   * the last import.
   */
  vaultLane(
    drivePseudonym: string,
    laneHeads: Record<string, number>,
  ): Promise<VaultLane> {
    return this.call('vaultLane', { drivePseudonym, laneHeads });
  }

  /**
   * What this device has to download to catch up with what other devices
   * backed up. `laneHeads` is the control plane's `{device: newest segment}`
   * map, `objectKeys` the listing. Call it with an empty listing first: when
   * `behind` is false there is nothing to list or download.
   * `publishedCheckpoint` is the highest `checkpoint_n` the control plane
   * reports: with an empty listing, a number above the newest checkpoint this
   * device holds also means `behind`, because a checkpoint pass writes no
   * segment and may carry edits that are nowhere else.
   * `unsupersededCheckpoints` are the older checkpoints the control plane
   * keeps because nothing contains them: with nothing else to fetch, the plan
   * is one of those this device does not hold, so its next checkpoint
   * contains it.
   */
  vaultPullPlan(
    drivePseudonym: string,
    devicePubkey: string,
    laneHeads: Record<string, number>,
    objectKeys: string[] = [],
    publishedCheckpoint = 0,
    unsupersededCheckpoints: number[] = [],
  ): Promise<VaultPullPlan> {
    return this.call('vaultPullPlan', {
      drivePseudonym,
      devicePubkey,
      laneHeads,
      objectKeys,
      publishedCheckpoint,
      unsupersededCheckpoints,
    });
  }

  /**
   * Record that a sealed segment is durably in the vault.
   *
   * Sealing and storing are separate steps: `vaultExport` produces bytes and
   * the caller uploads them afterwards. Until this is called the lane's
   * progress stays provisional, so a failed upload is retried against the same
   * view of what has been backed up.
   */
  vaultCommitSegment(
    drivePseudonym: string,
    devicePubkey: string,
    segment: number,
  ): Promise<void> {
    return this.call('vaultCommitSegment', {
      drivePseudonym,
      devicePubkey,
      segment,
    });
  }

  /**
   * Every file this drive references, by its hash, with the hashes of the
   * chunks it is cut into. None for a file that is one blob.
   */
  vaultFileChunks(driveSubject: string): Promise<Map<string, string[]>> {
    return this.call('vaultFileChunks', { driveSubject });
  }

  /** Whether this device holds the bytes for a file hash. */
  vaultBlobPresent(hash: string): Promise<boolean> {
    return this.call('vaultBlobPresent', { hash });
  }

  /**
   * Load one local file, verified against its hash, derive its id in this
   * vault and get its chunk layout. The worker keeps that one file until
   * `vaultBlobClose` or the next open.
   */
  vaultBlobOpen(
    hash: string,
    key: Uint8Array,
    keyEpoch: number,
  ): Promise<VaultBlobPlan> {
    return this.call('vaultBlobOpen', { hash, key, keyEpoch });
  }

  /** One chunk of the file opened with {@link vaultBlobOpen}, sealed. */
  vaultBlobChunk(
    hash: string,
    key: Uint8Array,
    keyEpoch: number,
    index: number,
  ): Promise<Uint8Array> {
    return this.call('vaultBlobChunk', { hash, key, keyEpoch, index });
  }

  vaultBlobClose(): Promise<void> {
    return this.call('vaultBlobClose');
  }

  /**
   * Open one stored file from its sealed chunks and store it if one of the
   * `wanted` hashes (plain BLAKE3) names it.
   */
  vaultBlobRestore(
    key: Uint8Array,
    keyEpoch: number,
    blobId: string,
    chunks: Uint8Array[],
    wanted: string[],
  ): Promise<VaultBlobRestoreResult> {
    return this.call('vaultBlobRestore', {
      key,
      keyEpoch,
      blobId,
      chunks,
      wanted,
    });
  }

  get isReady(): boolean {
    return this.ready && this.seeded;
  }

  /** True once the database is open here (or in the tab that leads), whether
   *  or not the bootstrap seed has finished. */
  get isOpen(): boolean {
    return this.ready;
  }

  /** True while another tab owns the database and this worker only forwards
   *  calls to it. Such a worker holds no file handle, so releasing it needs
   *  no wait for the leader's queue. */
  get isFollower(): boolean {
    return this.role === 'follower';
  }

  /** Hand writes still buffered in this tab to the leader (or the worker)
   *  without waiting for them to be applied. */
  sendBufferedWrites(): void {
    this.flushPendingPuts();
  }

  /** Actual open lifecycle, independent of the short read fallback and of
   * individual write timers. A ghost/follower/slow own open can still recover. */
  get openState(): 'pending' | 'open' | 'unavailable' {
    if (this.destroyed || this._unsupportedEnvironment) return 'unavailable';
    if (this.ready) return 'open';
    if (this.role === 'failed' && !this.openIsSlow) return 'unavailable';

    return 'pending';
  }

  /**
   * Resolves `true` as soon as the database is open, `false` when it has
   * failed for good or is still not open after `timeoutMs`.
   *
   * For writes whose local copy may be the only copy (an unhosted drive, an
   * offline save). A read can fall back to the server while the database opens
   * and should not wait; a write that has nowhere else to go should, because
   * `send()` rejects at once while the open is merely slow, and a load that
   * delays the open past its 17s cap would otherwise lose the write. See the
   * note at `OWN_BOOT_SETTLE_WAIT_MS` on why that cap itself must stay short.
   */
  whenOpen(timeoutMs: number): Promise<boolean> {
    const state = this.openState;
    if (state !== 'pending') return Promise.resolve(state === 'open');

    return new Promise<boolean>(resolve => {
      const done = (open: boolean) => {
        clearTimeout(timer);
        this.openWaiters.delete(done);
        resolve(open);
      };

      const timer = setTimeout(() => done(false), timeoutMs);

      this.openWaiters.add(done);
    });
  }

  /** Observe actual open/recovery or terminal failure, never an individual
   * write's timeout. Unsubscribe when replacing this database. */
  onOpenStateChange(listener: (open: boolean) => void): () => void {
    this.openStateListeners.add(listener);

    return () => this.openStateListeners.delete(listener);
  }

  /** Background startup/seed lifecycle. Reads use the shorter waitForInit;
   * individual writes must use whenOpen with a finite timeout. */
  whenOpenSettled(): Promise<boolean> {
    const state = this.openState;
    if (state !== 'pending') return Promise.resolve(state === 'open');

    return new Promise(resolve => {
      const unsubscribe = this.onOpenStateChange(open => {
        unsubscribe();
        resolve(open);
      });
    });
  }

  private settleOpenWaiters(open: boolean): void {
    for (const settle of [...this.openWaiters]) settle(open);
    for (const listener of [...this.openStateListeners]) listener(open);
    if (this.destroyed) this.openStateListeners.clear();
  }

  /** True once the WASM worker is initialized — independent of the
   *  bootstrap seed. Lookups for resources that aren't part of the
   *  bootstrap (i.e. user data) only need this; gating them on the seed
   *  blocks every cold-load useResource on a few hundred milliseconds
   *  of property puts they don't even depend on. */
  get isInitialized(): boolean {
    return this.ready;
  }

  setSeedPromise(promise: Promise<void>): void {
    this.seeded = false;
    this.seedPromise = promise.then(() => {
      this.seeded = true;
    });
  }

  /** Resolves when the WASM worker is initialized (lookups can run).
   *  Does NOT wait for the bootstrap seed — see {@link waitForReady}. */
  async waitForInit(): Promise<boolean> {
    if (this.ready) return true;
    if (!this.initPromise) return false;

    try {
      await this.initPromise;

      return this.ready;
    } catch {
      return false;
    }
  }

  async waitForReady(): Promise<boolean> {
    if (this.ready && this.seeded) return true;
    if (!this.initPromise) return false;

    try {
      await this.initPromise;
      // A background seed can wait for a late open; reads must still fall back.
      if (!this.ready) return false;
      if (this.seedPromise) await this.seedPromise;

      return this.ready && this.seeded;
    } catch {
      return false;
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.watchPage(false);
    this.ready = false;
    this.settleOpenWaiters(false);
    // Release the leader lock FIRST. If we're the leader, resolving the hold
    // frees the `navigator.locks` lease; if we're still queued, abort the
    // pending request. Without this, `destroy()` (notably the HMR dispose
    // hook) leaks the lock for the page's lifetime — a ghost leader the next
    // instance can't reclaim until it steals.
    this.attempt?.release();
    this.attempt = null;
    clearTimeout(this.leaderTimeout?.timer);
    this.leaderLockAbort?.abort();
    this.leaderLockAbort = null;
    this.bc?.close();
    this.worker?.terminate();
    this.limitClosingWorkers();
    this.bc = null;
    this.worker = null;
    this.ready = false;
    this.seeded = true;
    this.initPromise = null;
    this.seedPromise = null;

    for (const [, pending] of this.pending) {
      pending.reject(new RequestCancelledError('ClientDb worker destroyed'));
    }

    this.pending.clear();
    // Calls waiting for the page to come back find the instance destroyed.
    this.onReturned?.(Promise.resolve());
    this.onReturned = null;
  }

  /* ---------------------------- Internal send ----------------------------- */

  private async send(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    msg: Record<string, any>,
    retries = 1,
  ): Promise<unknown> {
    if (this.pendingPuts.length) this.flushPendingPuts();

    // Websocket fanout can call into the DB before init() has resolved
    // (leadership election + leader announce takes a few ticks). Wait for
    // init rather than rejecting — the caller already started init, we just
    // need to let it finish.
    // Again when the page left and came back during that wait.
    let waitedFor: Promise<void> | undefined;

    while (
      this.role === 'initializing' &&
      this.initPromise &&
      this.initPromise !== waitedFor
    ) {
      waitedFor = this.initPromise;
      await waitedFor;
    }

    if (this.destroyed) {
      throw new RequestCancelledError('ClientDb worker destroyed');
    }

    if (this.role === 'leader') {
      return this.sendAsLeader(msg, retries);
    }

    if (this.role === 'follower') {
      return this.sendToLeader(msg, retries);
    }

    if (this.role === 'failed') {
      // Leadership election timed out and we're parked. Fail fast so callers
      // like `computeDriveSyncState` and `useChildren` proceed in degraded
      // mode (in-memory only) instead of awaiting forever.
      throw new Error(
        `ClientDb unavailable: ${this._initError?.message ?? 'init failed'}`,
      );
    }

    throw new Error('ClientDbWorker send() called before init() completed');
  }

  /** A call of this tab to its own worker. When this tab gives the database
   *  up meanwhile, a call that is safe to repeat goes to the next leader:
   *  another tab, or this one when its page is back. */
  private async sendAsLeader(
    msg: Record<string, unknown>,
    retries: number,
  ): Promise<unknown> {
    try {
      return await this.sendToWorker(msg);
    } catch (e) {
      if (
        !(e instanceof LeaderLostError) ||
        retries === 0 ||
        !isRepeatable(msg)
      )
        throw e;

      return this.send(msg, retries);
    }
  }

  private sendToWorker(
    msg: Record<string, unknown>,
    onProgress?: (restarting?: boolean) => void,
  ): Promise<unknown> {
    // becomeLeader creates the worker before it opens the database. Only
    // init itself can run now. Start read watchdogs once the worker is ready.
    if (this.respawning && msg.type !== 'init') {
      onProgress?.(true);
      const { attempt } = this;

      return this.respawning.then(() => {
        if (this._initError) throw this._initError;
        if (this.attempt !== attempt) throw new LeaderLostError();
        onProgress?.();

        return this.sendToWorker(msg, onProgress);
      });
    }

    if (!this.worker) {
      return Promise.reject(new Error('ClientDb worker not initialized'));
    }

    const worker = this.worker;
    const id = String(this.nextId++);

    // A worker that died without an `error` event (the browser killed it under
    // memory pressure, say) never answers. The leader's own callers would wait
    // forever, and so would every follower behind it, because this tab keeps
    // answering `leader-ping`. Point reads take milliseconds, so give up on
    // them and let the caller fall back to the server.
    const limit =
      typeof msg.type === 'string' && POINT_READ_TYPES.has(msg.type)
        ? POINT_READ_TIMEOUT_MS
        : undefined;

    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;

      const giveUp = () => {
        if (limit === undefined || !this.pending.delete(id)) return;
        reject(
          new Error(
            `ClientDb worker made no progress toward ${msg.type} for ${limit / 1000}s — the local database is not responding.`,
          ),
        );
      };

      // Looks halfway, so whoever waits in another tab hears of a long job
      // before its own deadline, which started a moment earlier.
      const watch = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          if (this.isAtLongJob(id)) {
            watch();
            onProgress?.();
          } else if (limit !== undefined) {
            timer = setTimeout(giveUp, POINT_READ_TIMEOUT_MS / 2);
          }
        }, POINT_READ_TIMEOUT_MS / 2);
      };

      watch();

      this.pending.set(id, {
        worker,
        type: typeof msg.type === 'string' ? msg.type : undefined,
        sentAt: performance.now(),
        onQueueProgress:
          limit === undefined
            ? undefined
            : () => {
                watch();
                onProgress?.();
              },
        resolve: (data: unknown) => {
          clearTimeout(timer);
          resolve(data);
        },
        reject: (e: Error) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      worker.postMessage({ ...msg, id } as unknown as WorkerRequest);
    });
  }

  /** Whether request `id`, or one the worker got before it, is a long job. */
  private isAtLongJob(id: string): boolean {
    for (const [other, { type, sentAt }] of this.pending) {
      if (
        Number(other) <= Number(id) &&
        type !== undefined &&
        LONG_RPC_TYPES.has(type) &&
        performance.now() - (sentAt ?? 0) < LONG_RPC_LIMIT_MS
      )
        return true;
    }

    return false;
  }

  /** Another tab is opening the database and gets the time to finish. Without
   *  this, tabs whose calls wait would steal the lock from each other in turn
   *  and none would ever get it open. */
  private get otherTabIsOpening(): boolean {
    return Date.now() - this.otherTabOpeningAt < STEAL_SETTLE_WAIT_MS;
  }

  // A queued follower can win the lock while a ping or RPC is in flight. The
  // role stays 'follower' until its worker has opened OPFS.
  private canProbeLeader(): boolean {
    return (
      this.role === 'follower' &&
      !this.attempt &&
      !this.otherTabIsOpening &&
      !this.destroyed &&
      !this.opts.followerOnly
    );
  }

  private canReclaimLeaderLock(): boolean {
    return this.canProbeLeader() && !this.workerMissing;
  }

  /**
   * A call to the leader timed out. The leader answers pings from its main
   * thread even when its worker is hung, so the probe never reclaims it. Take
   * the lock now, or the next call waits the full timeout again. The person
   * only hears of it when neither we nor another tab gets the database open.
   */
  private recoverFromTimeout(error: Error): void {
    if (this.canReclaimLeaderLock()) this.requestLeaderLock(this.baseUrl, true);
    if (this.leaderTimeout) return;

    const report = () => {
      this.leaderTimeout = {};
      this.setBlocked(true);
      this.opts.onLeaderTimeout?.(error);
    };

    if (this.attempt || this.otherTabIsOpening) {
      this.leaderTimeout = {
        timer: setTimeout(report, STEAL_SETTLE_WAIT_MS),
        report,
      };
    } else {
      report();
    }
  }

  /** A takeover ended: the database is open again, or could not be opened. */
  private settleLeaderTimeout(recovered: boolean): void {
    const timeout = this.leaderTimeout;
    if (!timeout) return;

    clearTimeout(timeout.timer);
    if (recovered) this.leaderTimeout = null;
    else timeout.report?.();
  }

  /**
   * A request to the leader has gone unanswered. Ping it: a live leader
   * answers from its main thread within milliseconds, even while busy. If
   * nothing answers it is a ghost (frozen or discarded tab holding the lock),
   * so take the lock. Taking it replays the calls that are safe to repeat and
   * fails the rest with a retryable error, through `resumeAfterLeaderChange`.
   */
  private async reclaimFromSilentLeader(): Promise<void> {
    if (this.probingLeader || !this.bc || !this.canProbeLeader()) return;

    this.probingLeader = true;

    try {
      const pingedAt = Date.now();
      this.bc.postMessage({ type: 'leader-ping' } satisfies BroadcastMessage);
      await new Promise(resolve => setTimeout(resolve, LEADER_PROBE_WAIT_MS));

      if (!this.canProbeLeader() || this.lastLeaderAnnounceAt >= pingedAt)
        return;

      if (this.workerMissing) {
        // Nobody to ask and no way to open it here. A leader that was only
        // busy still answers the ping, and that ends this.
        this.park(this.workerMissing);

        return;
      }

      console.warn(
        '[ClientDb] the leader tab stopped answering; taking over the local database',
      );
      this.requestLeaderLock(this.baseUrl, true);
    } finally {
      this.probingLeader = false;
    }
  }

  private sendToLeader(
    msg: Record<string, unknown>,
    retries: number,
  ): Promise<unknown> {
    if (!this.bc) {
      return Promise.reject(
        new Error('ClientDb BroadcastChannel not initialized'),
      );
    }

    const id = String(this.nextId++);
    const limit =
      typeof msg.type === 'string' && POINT_READ_TYPES.has(msg.type)
        ? POINT_READ_TIMEOUT_MS
        : 30_000;
    let timeoutMs = limit;

    return new Promise((resolve, reject) => {
      // If the leader tab dies between sending the request and the
      // response coming back, the BroadcastChannel doesn't surface a
      // "peer closed" event — the pending entry sits forever.
      // Handoffs settle these entries through onLeaderChanged below. Keep a
      // deadline as well for a leader that stays alive but stops answering.
      const liveness = setTimeout(() => {
        if (this.pending.has(id)) void this.reclaimFromSilentLeader();
      }, LEADER_LIVENESS_CHECK_MS);

      const onTimeout = () => {
        clearTimeout(liveness);

        if (this.pending.has(id)) {
          this.pending.delete(id);
          const error = databaseHeldError(
            `ClientDb sendToLeader timed out after ${timeoutMs / 1000}s — leader tab may have closed.`,
          );

          this.recoverFromTimeout(error);
          reject(error);
        }
      };

      let timer = setTimeout(onTimeout, timeoutMs);

      this.pending.set(id, {
        onQueueProgress: restarting => {
          // Allow the normal boot window while the leader reopens OPFS.
          // Its next progress message starts a fresh deadline.
          timeoutMs = restarting
            ? Math.max(limit, OWN_BOOT_SETTLE_WAIT_MS)
            : limit;
          clearTimeout(timer);
          timer = setTimeout(onTimeout, timeoutMs);
        },
        onLeaderChanged: () => {
          this.pending.delete(id);
          clearTimeout(timer);
          clearTimeout(liveness);
          // Reads, flush, and content-addressed blob writes are safe to
          // repeat. A general write may have committed before its reply was
          // lost, and worker-local peer sessions cannot move across tabs.

          if (!isRepeatable(msg) || retries === 0) {
            reject(
              new RequestCancelledError(
                `ClientDb leader changed during ${msg.type}; please retry the operation.`,
              ),
            );

            return;
          }

          this.send(msg, retries - 1).then(resolve, reject);
        },
        resolve: (data: unknown) => {
          clearTimeout(timer);
          clearTimeout(liveness);
          resolve(data);
        },
        reject: (e: Error) => {
          clearTimeout(timer);
          clearTimeout(liveness);
          reject(e);
        },
      });
      this.bc!.postMessage({
        type: 'rpc-req',
        fromTab: this.tabId,
        id,
        payload: msg,
      } satisfies BroadcastMessage);
    });
  }
}
