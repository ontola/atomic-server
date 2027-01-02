import { isLoroPoisoned } from './loro-health.js';
import type { VersionVector } from 'loro-crdt';
import {
  readStoredUnhostedDrives,
  updateStoredUnhostedDrive,
  isUnhostedDrivesKey,
  DRIVE_HOST_PREFIX,
} from './unhosted-drives-storage.js';
import {
  installOntologyBundle,
  type InstallOntologyReport,
} from './ontology-bundle.js';
import { randomUUID } from './uuid.js';
import type { ScheduledSave, ResourceSaveState } from './scheduled-save.js';
import { ResourceReads } from './resource-reads.js';
import {
  SaveStatusCoordinator,
  type SaveSchedulerOptions,
} from './save-status-coordinator.js';
import {
  completeLocalDriveCopy,
  localAttachmentHashes,
} from './local-drive-copy.js';
import {
  encodeCommit as encodePeerCommit,
  encodeEphemeral as encodePeerEphemeral,
  decodeEphemeral as decodePeerEphemeral,
  EphemeralKind as PeerEphemeralKind,
  ErrorCode,
} from './ws-v2.js';
import { serializeDeterministically as serializePeerCommit } from './commit.js';
import { taskSchema } from './task-schema.js';
import {
  sharedVocabularyOntologies,
  sharedVocabularyProperties,
  sharedVocabularyClasses,
} from './shared-vocabularies.js';
import {
  mergeHistoryAttributions,
  parseHistoryAttribution,
  type HistoryAttribution,
} from './history-attribution.js';
import { ulid } from 'ulidx';
import type { Agent } from './agent.js';
import {
  canonicalDriveHash,
  canonicalDriveHashV2,
} from './canonical-drive-hash.js';
import {
  removeCookieAuthentication,
  setCookieAuthentication,
  signRequest,
} from './authentication.js';
import { Client, isOwnServerUrl, type FileOrFileLike } from './client.js';
import { isOriginBackoffError, noteOriginReachable } from './origin-backoff.js';
import {
  CommitBuilder,
  commitIdOf,
  getTimestampNow,
  isCommitSubject,
  type Commit,
} from './commit.js';
import { datatypeFromUrl, type Datatype } from './datatypes.js';
import {
  createSlotSeed,
  isSlotOrigin,
  slotMadeAt,
  slotMadeAtOf,
} from './slot.js';
import {
  AtomicError,
  OutboxPermissionError,
  isReadOnlyRefusal,
  asError,
  RequestCancelledError,
  ErrorType,
  isNotFound,
  isTransportError,
  isUnauthorized,
  isUnreachableLoopbackSubject,
  UNHOSTED_NOT_FOUND_MESSAGE,
  notInHostStoreMessage,
  NOT_AVAILABLE_LOCALLY_MESSAGE,
  NOT_AVAILABLE_SERVER_UNREACHABLE_MESSAGE,
} from './error.js';
import { EventManager } from './EventManager.js';
import { hasBrowserAPI } from './hasBrowserAPI.js';
import { collections } from './ontologies/collections.js';
import { commits } from './ontologies/commits.js';
import { core } from './ontologies/core.js';
import { dataBrowser } from './ontologies/dataBrowser.js';
import * as trashOps from './trash.js';
import { ensureSlot, isSlotMintingEnabled } from './slot-ensure.js';
import { slotValues, standardSlots } from './standard-slots.js';
import { server, type Server } from './ontologies/server.js';
import { notifications } from './ontologies/notifications.js';
import { calendar } from './ontologies/calendar.js';
import { contacts } from './ontologies/contacts.js';
import { conversations } from './ontologies/conversations.js';
import { forms } from './ontologies/forms.js';
import type { OptionalClass, UnknownClass } from './ontology.js';
import { JSONADParser } from './parse.js';
import {
  Resource,
  SaveQueuedError,
  unknownSubject,
  type ResourceReadState,
  type SaveOptions,
} from './resource.js';
import {
  type SearchOpts,
  type SemanticSearchOpts,
  buildSearchSubject,
  buildSemanticSearchSubject,
  matchingText,
} from './search.js';
import { stringToSlug } from './stringToSlug.js';
import { bytesToHex, hexToBytes, type JSONValue } from './value.js';
import { chunkHashes } from './file-bytes.js';
import {
  isTaskActivityKey,
  makeTaskActivityMessage,
  type TaskActivityEntry,
} from './task-activity.js';
import {
  RetiredReadError,
  RetiredSocketError,
  WSClient,
} from './websockets.js';
import { enableLoro, LoroLoader } from './loro-loader.js';
import { takeNewKey } from './CryptoProvider.js';
import {
  findLostHomeEntries,
  hasUnseededLists,
  type HomeSeed,
} from './home-seed.js';
import {
  SERVER_FIRST_DEADLINE_MS,
  withDeadline,
  withinTime,
} from './withDeadline.js';

/** How long a connected store waits on its local database before asking the server. */
const LOCAL_READ_DEADLINE_MS = 1_000;
/**
 * The same deadline while a drive sync pulls. The pull keeps the local
 * database's worker busy writing what the server sends, so a read queues
 * behind those writes for most of the second above, and a device opening a
 * large drive painted each sidebar item a second late. The server answers in
 * tens of milliseconds, so it is asked almost at once. A sync that only
 * compares does not count: every page load starts with one, and the first
 * reads then share the worker with the database's own start.
 */
const LOCAL_READ_DEADLINE_DURING_PULL_MS = 150;
import {
  BLOB,
  CHUNKS,
  endpoints,
  INTERNAL_ID,
  isLoopbackHost,
} from './urls.js';
import {
  hasLocalNetworkConsent,
  holdLocalNetworkRequest,
  isLocalNetworkHeldError,
  localNetworkHeldError,
  onLocalNetworkChange,
} from './local-network.js';
import { SERVER_MANAGED_PROPS } from './server-managed-props.js';
import { initOntologies } from './ontologies/index.js';
import { decodeB64, encodeB64, encodeB64Url } from './base64.js';
import {
  agentSubject as agentSubjectOf,
  canonicalizeScheme,
  isAgentSubject,
  agentPublicKey,
  isAtomicIdentifier,
  isMangledLegacySubject,
  isBlobSubject,
  isLensSubject,
  isSlotSubject,
  isPropertySubject,
  commitSubject,
  blobSubject,
  ATOMIC_AGENT_PREFIX,
} from './subject.js';
import { propertyId, verifyPropertyId } from './property-identity.js';
import {
  LensIndex,
  lensId,
  parseTransform,
  readTransformValue,
  verifyLensId,
} from './lens.js';
import {
  encodeGenesisCert,
  GENESIS_VERSION_V1,
  privateDriveCert,
  subjectForSignature,
  type GenesisCert,
} from './genesis.js';
import type {
  ClientDbOutboxWrite,
  ClientDbRow,
  ClientDbQueryOpts,
  ClientDbQueryResult,
} from './client-db.js';
import { nativeHostOf, type StoreDatabase } from './client-db.native.js';
import {
  DrivePresenceManager,
  type LocalPresenceListener,
  type PresenceEntry,
} from './presence.js';
import { perfMark, perfSpan } from './perf-trace.js';
import {
  LocalOutbox,
  isPendingDepsRefusal,
  refusalCode,
  isDefiniteRefusal,
  isOutboxDatabase,
  isMadeAgain,
  isSettledDestroyRefusal,
  runBounded,
  isTerminalCommitError,
  isUnrecoverableCommitError,
  isBlockingDrainError,
  isBenignTerminalCommitError,
  isMissingParentRefusal,
  isCausalityConflictRefusal,
  droppedPropertiesOf,
  isNotEnrolledError,
  isNotEnrolledRefusal,
  isOwnerModeRefusal,
  type OutboxEntry,
} from './local-outbox.js';

/** Function called when a resource is updated or removed */
type ResourceCallback<C extends OptionalClass = UnknownClass> = (
  resource: Resource<C>,
) => void;
/** Callback for Loro CRDT document sync updates */
type LoroSyncCallback = (update: Uint8Array) => void;
/** Callback for Loro ephemeral updates (cursors, presence) */
type LoroEphemeralCallback = (update: Uint8Array) => void;
/** Callback for drive-scoped presence updates */
type PresenceCallback = (update: Uint8Array) => void;
type SubjectCallback = (subject: string, drive?: string) => void;
type AppCodeCallback = (
  app: string,
  code: string | Uint8Array,
  previous?: string,
) => void;

/** The public key an agent subject names, whatever its spelling. */
function agentKeyOf(subject: string): string {
  return (agentPublicKey(subject) ?? subject)
    .replace(/=+$/, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

/** Callback called when the stores agent changes */
type AgentCallback = (agent: Agent | undefined) => void;
type ErrorCallback = (e: Error) => void;
type ConnectionStateCallback = (connected: boolean) => void;
type SyncStatusCallback = (status: StoreSyncStatus) => void;
type CommitLogCallback = (entries: CommitLogEntry[]) => void;

export interface RepeatedCommitFailure {
  subject: string;
  error: Error;
  failures: number;
  /** Origin the writes are sent to. */
  server: string;
  /** Drive the store was on when the write kept failing. */
  drive?: string;
  /** Milliseconds since the write first became dirty. */
  ageMs: number;
  /** Writes still waiting in the outbox, this one included. */
  outboxSize: number;
  /** Whether the websocket to the server was up. */
  connected: boolean;
  /** The write creates the resource, so it can fail for its parent. */
  isGenesis: boolean;
  /** A finished drive resync already re-armed this write once. */
  rearmedAfterResync: boolean;
}

type RepeatedCommitFailureCallback = (failure: RepeatedCommitFailure) => void;

/**
 * Lets the app deal with a drive the server refuses as "not enrolled" before
 * the store reports it. `drive` is the drive the refusal names. Resolve `true`
 * when the drive was handled (for instance switched to browser-only), so
 * there is nothing left to report. Resolve `'pending'` when the app could not
 * decide yet and keeps trying: nothing is reported now, and the app calls
 * {@link Store.refusedDriveUnresolved} if it ends up leaving the drive alone.
 * Resolve `false`, or reject, to leave the report as it is. Called at most
 * once per drive per session (again after a `false`).
 */
export type RefusedDriveHandler = (
  drive: string,
  message: string,
) => boolean | 'pending' | Promise<boolean | 'pending'>;

type ServerURLCallback = (serverURL: string) => void;
type DriveCallback = (drive: string) => void;

/** Called when the server reports vector index activity for a drive (via websocket). */
export type IndexingStatusCallback = (indexing: boolean) => void;

/**
 * Delivers a signed commit somewhere other than a server: a host app that
 * holds the real store (the Flutter app's embedded renderer hands it to Rust
 * over a JS channel). Resolves with the commit as stored, like a server's
 * answer to `POST /commit`; rejects when the commit was refused.
 */
export type CommitTransport = (commit: Commit) => Promise<Commit>;

/** How long a migration fetch may take before the answer stops being useful.
 *  These are servers the device may never reach; sign-in must not wait on
 *  them. */
const LEGACY_FETCH_DEADLINE_MS = 5_000;

/** How long a drive sync waits for the repair of one update. */
const REPAIR_DEADLINE_MS = 30_000;

/** Subjects per `GET_MANY` when `makeDriveLocal` fills in a drive. */
const DRIVE_DOWNLOAD_BATCH = 64;

/** How far `makeDriveLocal` is with downloading what this device lacks. */
export type DriveDownloadProgress = { done: number; total: number };

/** Files {@link Store.syncDriveToServerAndVerify} asks about at once. */
const FILE_CHECK_CONCURRENCY = 8;

/** Where a drive's edits go. See {@link Store.routeOf}. */
export type DriveRoute =
  | { at: 'local' }
  | { at: 'server'; url: string }
  | { at: 'unknown' };

/** The companion server of a drive, or undefined for the server in use.
 *  `remembered` is the server this store keeps for the drive. */
export type DriveServerResolver = (
  drive: string,
  remembered?: string,
) => string | undefined;

type Fetch = typeof fetch;
type CreateResourceOptions = {
  /** Optional subject of the new resource, if not given the store will generate a random subject */
  subject?: string;
  /** Parent the subject belongs to, defaults to the serverUrl */
  parent?: string;
  /** Set to true if the resource should not have a parent. (For example Drives don't have parents) */
  noParent?: boolean;
  /** Subject(s) of the resources class */
  isA?: string | string[];
  /** Any additional properties the resource should have */
  propVals?: Record<string, JSONValue>;
  /** Known datatypes for propVals that should not fetch Property metadata. */
  propDatatypes?: Record<string, Datatype>;
  /** `propVals` are copied from another resource, see `isEdit` in {@link Resource.set}. */
  isCopy?: boolean;
  /** Set to true if the resource should have a DID as subject. Defaults to `true` for `did:ad` agents, otherwise `false`. */
  did?: boolean;
  /** When set, the resource is minted from this cert (deterministic DID)
   *  instead of a random-nonce certificate. */
  genesisCert?: GenesisCert;
  /** The date (Unix ms) of the genesis certificate, instead of now. It can not
   *  be changed afterwards. */
  createdAt?: number;
  /** Start content of a private drive, see {@link HomeSeed}. */
  homeSeed?: HomeSeed;
  /** Seed a body or other state before the first save signs its genesis. */
  deferGenesis?: boolean;
  /**
   * Create a Property under its content-addressed ID, `atomic:prop:{blake3}`,
   * derived from `parent`, `propVals[shortname]` and `propVals[datatype]`
   * (see docs/src/schema/property-identity.md). No genesis cert is minted; the
   * resource is still signed as a genesis commit. Returns the existing Property
   * when the store already has it.
   *
   * This is an explicit opt-in rather than inferred from `isA`: the ID is
   * immutable and the three inputs must be known up front, so a caller that
   * builds a Property draft in steps must not silently get a hashed subject.
   */
  contentAddressedProperty?: boolean;
  /**
   * Create a Lens under its content-addressed ID, `atomic:lens:{blake3}`,
   * derived from `propVals[lensFrom]`, `propVals[lensTo]` and
   * `propVals[lensTransform]` (see docs/src/schema/lenses.md). Returns the
   * existing Lens when the store already has it.
   */
  contentAddressedLens?: boolean;
};

export interface StoreOpts {
  /** The default store URL, where to send commits and where to create new instances */
  serverUrl?: string;
  /** Default Agent, used for signing commits. Is required for posting things. */
  agent?: Agent;
  /**
   * Whether to open a WebSocket to `serverUrl` right away. Defaults to true.
   *
   * `false` is for a `serverUrl` that is known not to run an atomic-server:
   * the managed deployment serves this app from a shared origin that is a
   * plain static host, and a socket to it can only fail — every few seconds,
   * forever, with an error toast each time. The URL is still needed (relative
   * subjects resolve against it), so it is kept; only the connection is not
   * attempted. A later `setServerUrl` to a real node connects as usual.
   */
  connect?: boolean;
  /**
   * Whether a server runs at `url`. Left out, every `serverUrl` counts as one.
   * An app that a plain static host serves says no for that host, so that a
   * drive without a known server is read from this device, see
   * {@link Store.readsLocally}.
   */
  runsServer?: (url: string) => boolean;
  /**
   * For native shells: drives and reads come from a native node, so no drive
   * counts as unhosted here. Without a client database an edit cannot wait on
   * this device either, so a save is refused while its server is not
   * connected. With one (the shell uses another server than its own node) the
   * edit is queued like in a browser, see {@link Store.canQueueOffline}.
   */
  requireOnlineWrites?: boolean;
  /** Where commits go instead of a server, see {@link Store.setCommitTransport}. */
  commitTransport?: CommitTransport;
  /**
   * There is no server, and never will be: a host app holds the real store
   * and answers through the client database (the Flutter app's embedded
   * renderer). Every read comes from that database, nothing is fetched over
   * HTTP and no auth cookie is made. Without this, a read that "asks the
   * server" signed a request through the host (which signs only commits) and
   * failed the resource it was meant to refresh. Implies `connect: false`.
   */
  noServer?: boolean;
  /**
   * Keep data in memory only, when no client database is attached: a save to
   * an unhosted Drive completes once the change is in the Store, with
   * receipt boundary `memory`, and nothing survives a restart. For scripts,
   * tests and the first steps of an app, before persistence is added (see
   * {@link Store.setClientDb}). Without it, such a save is refused, so an app
   * that meant to persist cannot report a save it would lose.
   */
  inMemory?: boolean;
  /**
   * EXPERIMENTAL: take the key logs of agents that a server sends, so that the
   * local database knows which keys were replaced. Off by default; the format
   * can still change.
   */
  acceptAgentLogs?: boolean;
}

export interface StoreSyncStatus {
  serverConnected: boolean;
  /** Last WebSocket/server connection error, if the server is currently offline. */
  serverConnectionError?: string;
  /** True iff EITHER the WS-driven drive sync is mid-handshake OR
   * the outbox is currently draining. */
  syncInProgress: boolean;
  /** Drives being reconciled with the server, excluding ordinary saves. */
  syncingDrives?: readonly string[];
  /** Everything locally edited but not yet acked by the server: outbox
   *  entries (minus blocked), in-flight `save()`s, AND saves still parked
   *  in a UI debounce timer (`startScheduledSave`). `0` means "safe to
   *  reload/navigate — nothing will be lost". */
  pendingDirtyCount: number;
  /** Entries parked on an unrecoverable error (e.g. `401 Unauthorized`): kept
   *  for visibility but no longer retried. Excluded from `pendingDirtyCount`
   *  (they aren't "in progress"). A fresh edit re-arms them. */
  blockedCount: number;
  serverUrl: string;
  /** `undefined` when no drive has been selected (cold open before
   *  `setDrive`). Callers must handle the absent case rather than
   *  treat the server URL as a stand-in drive — a bare host URL is
   *  not a real drive subject. */
  drive: string | undefined;
  clientDbReady: boolean;
  /** True if a ClientDb was attached to the store (regardless of readiness). */
  clientDbAttached: boolean;
  /** Message of the error that prevented ClientDb init, if init has failed. */
  clientDbError?: string;
  lastDriveSync?: {
    drive: string;
    count: number;
    timestamp: number;
  };
  /** Set after a local sync write failed or the server refused a SYNC_PUSH
   *  (`SYNC_REJECTED`: no write right, quota, not enrolled). Local edits
   *  are kept and offered again on the next handshake. Cleared by the
   *  next successful sync of that drive. */
  lastDriveSyncError?: {
    drive: string;
    message: string;
    code?: number;
    timestamp: number;
  };
}

/** One reconciliation, scoped to a drive and a local database attachment. */
export interface DriveSyncSession {
  drive: string;
  // SYNC_OK has no request id. Before a diff it answers the probe or full
  // hash. After a diff each outgoing chunk needs its own acknowledgement.
  uploads: 'probe' | 'preparing' | number;
  pulling: boolean;
  writes: Promise<unknown>[];
  count: number;
  /** Replies the server still owed an earlier round of this drive on the
   * same socket when this one started. Those arrive first and are not ours. */
  skip: number;
  started?: Promise<void>;
  bulk?: boolean;
  /** Subjects a bulk pull sent to the database worker because nothing held
   *  them in memory at that moment. Which of them were opened since is only
   *  known at the end of the pull, so all are kept. */
  direct?: Set<string>;
  probe?: DriveSyncState;
  /** The connection the round belongs to. */
  signal?: AbortSignal;
  /** The drive's root is neither here nor in the answer: the reader may read
   *  only a part of the drive. */
  partial?: boolean;
}

interface DriveSyncRecord {
  active?: DriveSyncSession;
  completed?: StoreSyncStatus['lastDriveSync'];
  /** See {@link DriveSyncSession.partial}, of the completed round. */
  partial?: boolean;
  error?: StoreSyncStatus['lastDriveSyncError'];
}

/** Compact representation of all Loro version vectors in a drive, for sync comparison. */
export interface DriveSyncState {
  drive: string;
  driveHash: string;
  /** Unique peer IDs across all resources, sorted. Counter arrays are indexed by this. */
  peers: string[];
  /** subject → counter array (indexed by `peers`). Empty for a sparse state. */
  resources: Record<string, number[]>;
  /** Sparse form (`hashVersion` 2): subject → peer → counter, non-zero
   *  counters only. Set instead of `peers` and `resources`. */
  vvs?: Record<string, Record<string, number>>;
  /** Which drive hash `driveHash` is: 1 (dense) or 2 (sparse). */
  hashVersion?: 1 | 2;
}

export interface CommitLogPropertySummary {
  property: string;
  value: JSONValue;
  /**
   * `changed` — value differs from the prior commit (or this is the first
   * commit we've logged for the subject).
   * `removed` — present in the prior commit but absent now.
   */
  changeType: 'changed' | 'removed';
}

export interface CommitLogEntry {
  id: string;
  timestamp: number;
  direction: 'outgoing' | 'incoming';
  /**
   * - `pending`  — locally signed, queued, not yet posted to the server.
   * - `sent`     — server accepted the commit.
   * - `failed`   — server rejected, or the network call threw.
   * - `received` — incoming commit pushed to us by the server.
   */
  status: 'pending' | 'sent' | 'failed' | 'received';
  subject: string;
  signer?: string;
  previousCommit?: string;
  commitId?: string;
  hasLoroUpdate: boolean;
  destroy: boolean;
  summary: string;
  error?: string;
}

/** These Events trigger certain Handlers */
export enum StoreEvents {
  /**
   * Whenever `Resource.save()` is called, so only when the user of this library
   * performs a save action.
   */
  ResourceSaved = 'resource-saved',
  /** User perform a Remove action */
  ResourceRemoved = 'resource-removed',
  /**
   * User explicitly created a Resource through a conscious action, e.g. through
   * the SideBar.
   */
  ResourceManuallyCreated = 'resource-manually-created',
  /** This page saved the code of an app: see {@link Store.notifyAppCodeSaved}. */
  AppCodeSaved = 'app-code-saved',
  /** Event that gets called whenever the stores agent changes */
  AgentChanged = 'agent-changed',
  /** Event that gets called whenever the server url changes */
  ServerURLChanged = 'server-url-changed',
  /** Event that gets called whenever the drive changes */
  DriveChanged = 'drive-changed',
  /** Event that gets called whenever the websocket/server connection changes */
  ConnectionChanged = 'connection-changed',
  /** Event that gets called whenever sync/debug status changes */
  SyncStatusChanged = 'sync-status-changed',
  CommitLogChanged = 'commit-log-changed',
  /**
   * Fires every time a resource is added, merged, or replaced in the store —
   * for both local commits and remote `UPDATE` pushes. This is the single
   * signal that drives live collection membership: a `useCollection` listener
   * checks if the changed resource matches its filter and updates the cached
   * page in place, so a remote chat message no longer triggers a `/query`
   * refetch storm across every visible collection.
   */
  ResourceUpdated = 'resource-updated',
  /** Event that gets called whenever the store encounters an error */
  Error = 'error',
  /**
   * Vector search indexing for a drive root (from websocket `INDEX_STATUS`).
   * Use `store.on(StoreEvents.Indexing, driveSubject, callback)`.
   */
  Indexing = 'indexing',
  /**
   * A queued write has failed several drains in a row and is still being
   * retried. Meant for error reporting, not for the user.
   */
  CommitRepeatedlyFailing = 'commit-repeatedly-failing',
}

export interface ImportJsonADOptions {
  /** Where the resources will be imported to  */
  parent: string;
  /** Danger: Replaces Resources with matching subjects, even if they are not Children of the specified Parent. */
  overwriteOutside?: boolean;
}

export interface AddResourcesOpts {
  /** If true, the resource will not be compared to the existing resource in the store. This is useful when you want to force an update. */
  skipCommitCompare?: boolean;
  replaceLoroDocsFromRemote?: boolean;
  /** The state was read from the local database, see {@link MergeOptions}. */
  fromLocalDatabase?: boolean;
  /** If the resource was fetched via an alias, we should record that alias. */
  alias?: string;
}

const DRIVE_PROP = 'https://atomicdata.dev/properties/drive';
/** Mirrors `SUBDOMAIN` in the server's `lib/src/urls.rs` (not yet part of a
 *  generated ontology). Serves the drive on its own subdomain. */
const SUBDOMAIN_PROP = 'https://atomicdata.dev/properties/subdomain';

/**
 * Opt-in tracing for search, mirroring `ws-debug`:
 * `localStorage.setItem('search-debug', '1')`.
 *
 * These lines used to be bare `console.debug`, on the assumption that browsers
 * hide that behind a "Verbose" log level. Chrome does; Safari's Web Inspector
 * shows Debug messages by default, so every visitor there saw the query, the
 * full search URL and the result count for each search — several per page
 * load. Diagnostics have to be asked for, not opted out of.
 */
const SEARCH_DEBUG =
  typeof localStorage !== 'undefined' &&
  localStorage.getItem('search-debug') === '1';

function searchDebug(...args: unknown[]): void {
  if (SEARCH_DEBUG) {
    console.debug(...args);
  }
}

export interface CreateDriveOpts {
  /** Create the drive unhosted: no server hosts it until explicit hosting enrollment. */
  unhosted?: boolean;
  /**
   * Origin of the server that hosts the drive, also when the Store is connected
   * to another one. That server has to accept the drive: if it cannot be
   * reached or refuses, `createDrive` throws and nothing is kept or listed.
   * Without it the drive goes to the Store's own server, or waits for it.
   */
  server?: string;
  /** Shown on the drive page. Personal drives default to 'Your personal drive.'. */
  description?: string;
  /** Subdomain to serve the drive on (e.g. 'my-drive'). */
  subdomain?: string;
  /** Name to persist on the Agent resource as part of the same commit that
   *  links `privateDrive`. Only applies to personal drives — avoids a
   *  separate save for callers (e.g. dev-drive) that want the agent to be
   *  renderable as a named resource right away. */
  agentName?: string;
  /** A personal drive is the agent's derived home DID (same subject on every
   *  device). It is linked as `privateDrive` for older clients and hosts the
   *  saved-drives switcher list. A non-personal drive is pushed onto that
   *  list. Defaults to true. */
  personal?: boolean;
}

/**
 * Handlers are functions that are called when a certain event occurs.
 */
type StoreEventHandlers = {
  [StoreEvents.ResourceSaved]: ResourceCallback;
  [StoreEvents.ResourceRemoved]: SubjectCallback;
  [StoreEvents.ResourceManuallyCreated]: ResourceCallback;
  [StoreEvents.AppCodeSaved]: AppCodeCallback;
  [StoreEvents.AgentChanged]: AgentCallback;
  [StoreEvents.ServerURLChanged]: ServerURLCallback;
  [StoreEvents.DriveChanged]: DriveCallback;
  [StoreEvents.ConnectionChanged]: ConnectionStateCallback;
  [StoreEvents.SyncStatusChanged]: SyncStatusCallback;
  [StoreEvents.CommitLogChanged]: CommitLogCallback;
  [StoreEvents.ResourceUpdated]: ResourceCallback;
  [StoreEvents.Error]: ErrorCallback;
  [StoreEvents.CommitRepeatedlyFailing]: RepeatedCommitFailureCallback;
  /** Only used via `on(Indexing, drive, cb)`; not emitted through EventManager. */
  [StoreEvents.Indexing]: IndexingStatusCallback;
};

export interface ResourceTreeTemplate {
  [property: string]: true | ResourceTreeTemplate;
}

/** Ingress source for {@link IncomingChange}. One enum for every
 * code path that produces resource state. */
export type ChangeSource =
  | 'ws-pending-get'
  | 'ws-sub-push'
  | 'ws-sync-push'
  | 'ws-query-update'
  | 'http-fetch'
  | 'local-pre-push'
  | 'local-acked'
  | 'local-post'
  | 'offline-replay'
  | 'peer-sync';

/** One authoritative-or-local resource update. Either `loroBytes`
 * (WS paths) or `resource` (HTTP/local/offline) must be set. */
export interface IncomingChange {
  subject: string;
  loroBytes?: Uint8Array;
  resource?: Resource;
  /** `did:ad:commit:<sig>` — used for echo dedup on the loroBytes path. */
  commitId?: string;
  source: ChangeSource;
  receivedAt?: number;
  forceNotify?: boolean;
  replaceLoroDocsFromRemote?: boolean;
}

/** Returns True if the client has WebSocket support */
const supportsWebSockets = () => typeof WebSocket !== 'undefined';
/** These endpoints build a new result document for each request. */
const isComputedResult = (subject: string) =>
  /^https?:\/\/[^?#]+\/(?:query|search)\?/.test(subject);
const isTemporarySubject = (subject: string) =>
  subject.startsWith('_new:') || subject.startsWith('_local:');

/**
 * Whether a failed direct fetch of a foreign subject is worth retrying
 * through the own server's `/path` proxy: the origin could not be reached
 * (network, DNS, CORS) or failed itself (5xx). A 404 or 401 is an answer
 * about the resource, which the proxy would only repeat.
 */
function isProxyWorthyError(error?: Error): boolean {
  if (!error) return false;

  return (
    isTransportError(error) ||
    (error instanceof AtomicError && error.type === ErrorType.Server)
  );
}

/** Record whether the server has what this entry needs. A change is news, so
 *  the entry may be announced again. */
function setServerLacks(entry: OutboxEntry, lacks: boolean): void {
  if (!!entry.serverLacks === lacks) return;

  entry.serverLacks = lacks || undefined;
  entry.blockedNotified = undefined;
}

/**
 * Whether a drain error is one a server gives when it does not have the
 * resource or its parent. `PENDING_DEPS` alone does not prove that: only an
 * entry already marked `serverLacks` may be judged by this.
 */
function isServerLacksFailure(e: unknown): boolean {
  const error = asError(e);
  const code = error instanceof AtomicError ? error.code : undefined;

  return (
    isNotFound(error) ||
    isMissingParentRefusal(error.message, code) ||
    isPendingDepsRefusal(error.message, code)
  );
}

/**
 * Subjects of the vocabulary every host carries in its own store.
 *
 * They are `atomicdata.dev` URLs that name a shape, not a deployment: a fixed,
 * tiny set that an installed server answers from its own data. Reaching them
 * over the public catalog would make an offline or firewalled install depend
 * on a website, so {@link Store.fetchResourceFromServer} routes them through
 * the host's `/path` proxy, and {@link Store.fetchResourceWithLocalFallback}
 * asks the host for them directly rather than local-first.
 */
export function isEmbeddedVocabulary(subject: string): boolean {
  return (
    embeddedVocabulary.has(subject) ||
    subject === 'https://atomicdata.dev/task/v1' ||
    (sharedVocabularyOntologies as readonly string[]).includes(subject)
  );
}

const embeddedVocabulary = new Set<string>([
  ...Object.values(taskSchema.properties),
  ...Object.values(taskSchema.tags),
  ...Object.values(taskSchema.intervals),
  ...sharedVocabularyProperties,
  ...sharedVocabularyClasses,
  // These classes ship in lib/defaults/plugins.json on every host. Their
  // public atomicdata.dev URLs are not published on the catalog yet.
  server.classes.plugin,
  server.classes.release,
  server.classes.installation,
  server.classes.listing,
  server.classes.externalApp,
  server.properties.homepage,
  server.properties.openUrlTemplate,
  server.properties.handlesClasses,
  // Endpoint responses and issued app keys use these fixed terms during
  // bootstrap. They ship in default_store.json; a catalog outage must not
  // stall creating an app or flushing the local database.
  server.classes.endpointResponse,
  server.properties.responseMessage,
  server.properties.status,
  dataBrowser.properties.resources,
  core.properties.importBaseline,
  core.properties.importResolution,
  core.properties.importReferenceReview,
  // lib/defaults/notifications.json, likewise not on the catalog yet.
  ...Object.values(notifications.classes),
  ...Object.values(notifications.properties),
  // lib/defaults/calendar.json, likewise.
  ...Object.values(calendar.classes),
  ...Object.values(calendar.properties),
  // lib/defaults/contacts.json, likewise.
  ...Object.values(contacts.classes),
  ...Object.values(contacts.properties),
  // lib/defaults/conversations.json, likewise.
  ...Object.values(conversations.classes),
  ...Object.values(conversations.properties),
  // lib/defaults/forms.json, likewise not on the catalog yet.
  ...Object.values(forms.classes),
  ...Object.values(forms.properties),
]);

/**
 * How long resource fallback and collection reads wait for the app's
 * expected local database to attach. It is a boot-time event — `initClientDb` derives a
 * database name and unwraps a key first — so it either happens within seconds
 * of the page loading or not at all. Waiting avoids premature resource
 * failures and redundant server queries, and happens only when a database
 * was actually announced (see `Store.expectClientDb`).
 */
const CLIENT_DB_ATTACH_GRACE = 5000;
const OUTBOX_DATABASE_OPEN_WAIT_MS = 30_000;

/**
 * Cheap equality for commit-log property values. Strict `===` would always
 * report arrays/objects as different even when their contents match, so the
 * commit log would treat untouched array properties (e.g. `isA`) as
 * "changed" on every commit. JSON-stringifying for the few rich values is a
 * bounded cost — propvals are tiny and we only do this on log entry build.
 */
function commitLogValuesEqual(
  a: unknown | undefined,
  b: unknown | undefined,
): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  if (typeof a !== typeof b) return false;
  if (typeof a !== 'object') return false;

  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/**
 * An in memory store that has a bunch of usefful methods for retrieving Atomic
 * Data Resources. It is also resposible for keeping the Resources in sync with
 * Subscribers (components that use the Resource), and for managing the current
 * Agent (User).
 */
/** How many snapshots one slice of the version-vector read covers. The worker
 *  answers reads in order, so this is the longest a screen's read can wait
 *  behind the scan (about 40 ms at 500 on a laptop). */
const VV_SLICE = 500;

/** Reads a drive's version vectors in slices, so reads queued on the database
 *  worker run between them. One call for 10k resources held the worker for
 *  about 0.8 s and the screen's first reads waited that long. */
async function readDriveVersionVectors(
  db: StoreDatabase,
  drive: string,
): Promise<Record<string, Record<string, number>>> {
  if (!db.getDriveSubjects || !db.getVersionVectorsForSubjects) {
    return db.getVersionVectorsForDrive(drive);
  }

  const subjects = await db.getDriveSubjects(drive);

  if (subjects.length <= VV_SLICE) {
    return db.getVersionVectorsForDrive(drive);
  }

  const all: Record<string, Record<string, number>> = {};

  for (let i = 0; i < subjects.length; i += VV_SLICE) {
    Object.assign(
      all,
      await db.getVersionVectorsForSubjects(subjects.slice(i, i + VV_SLICE)),
    );
  }

  return all;
}

/** A readable reason for a caught value; an Error logs as `{}` otherwise. */
function describeError(e: unknown): string {
  if (e instanceof Error) return e.message;

  try {
    return typeof e === 'string' ? e : (JSON.stringify(e) ?? String(e));
  } catch {
    return String(e);
  }
}

/** How long a refused-drive lookup that found nothing is trusted. */
const REFUSED_DRIVE_RETRY_MS = 30_000;

export class Store {
  /** A list of all functions that need to be called when a certain resource is updated */
  public subscribers: Map<string, ResourceCallback[]>;
  /** Subjects held live on their own, not via the open drive: see
   *  {@link Store.subscribeLive}. Counted, so each holder can let go. */
  public liveSubjects: Map<string, number> = new Map();
  private loroSyncSubscribers: Map<string, LoroSyncCallback[]> = new Map();
  private loroEphemeralSubscribers: Map<string, LoroEphemeralCallback[]> =
    new Map();
  private presenceSubscribers: Map<string, PresenceCallback[]> = new Map();
  /** One presence manager per drive; managers remove themselves when
   *  their last subscriber leaves. */
  private presenceManagers: Map<string, DrivePresenceManager> = new Map();
  private localPresenceListeners = new Set<LocalPresenceListener>();
  /** This tab's presence session, shared by every channel it announces in. */
  public readonly presenceSessionId: string = randomUUID();
  private injectedFetch: Fetch;
  /** The base URL of an Atomic Server. Where commits, search, and
   *  new-instance requests are sent. */
  private serverUrl: string;
  /**
   * A server URL that was set with `connect: false` — an origin known to run
   * no atomic-server. Remembered so a later `setServerUrl`/`setDrive` back to
   * the same URL (the drive defaults to it) does not open the socket after
   * all. Switching to any other URL connects as usual.
   */
  private serverUrlWithoutSocket?: string;
  /** The current Drive subject (DID or HTTP URL). `undefined` until
   *  `setDrive` is called — there is no implicit fallback to the
   *  server URL: a host URL is not a real drive subject and treating
   *  it as one made drive-scoped paths (SYNC_VV, `encodeSub`,
   *  collection filters) walk or subscribe to nothing. */
  private drive: string | undefined;
  // A server root can be open in the sidebar while the last actual drive
  // remains the scope for sync and local queries.
  private selectedRoot?: string;
  /** All the resources of the store */
  private _resources: Map<string, Resource>;
  private taskWork?: {
    readonly task: string;
    readonly drive: string;
    readonly key: string;
    readonly agent: string;
  };
  private readonly taskWorkListeners = new Set<() => void>();

  public readonly getWorkingTask = (): string | undefined =>
    this.taskWork?.task;

  public readonly subscribeWorkingTask = (
    listener: () => void,
  ): (() => void) => {
    this.taskWorkListeners.add(listener);

    return () => this.taskWorkListeners.delete(listener);
  };

  public stopTaskWork(): void {
    if (!this.taskWork) return;

    // Seal edits under the old context before changing it. The outbox
    // may sign several Loro changes later in a single envelope.
    for (const resource of this._resources.values())
      resource.finishTaskWorkBoundary();
    this.taskWork = undefined;
    for (const listener of this.taskWorkListeners) listener();
  }

  public startTaskWork(task: string, drive: string, key: string): void {
    const agent = this.getAgent()?.subject;
    if (!agent || !isTaskActivityKey(key)) return;
    this.stopTaskWork();
    // Pending writes made before activation must never inherit the task.
    for (const resource of this._resources.values())
      resource.finishTaskWorkBoundary();
    this.taskWork = { task, drive: canonicalizeScheme(drive), key, agent };
    for (const listener of this.taskWorkListeners) listener();
  }

  public taskWorkMessage(resource: Resource, token: string): string {
    const work = this.taskWork;
    if (
      !work ||
      this.getAgent()?.subject !== work.agent ||
      resource.new ||
      !isAtomicIdentifier(resource.subject) ||
      resource.subject.includes('?') ||
      resource.subject.includes('#') ||
      this.isUnhostedSubject(resource.subject)
    )
      return token;

    const drive = resource.get('https://atomicdata.dev/properties/drive');
    if (typeof drive !== 'string' || canonicalizeScheme(drive) !== work.drive)
      return token;

    return makeTaskActivityMessage(work.key, resource.subject, token);
  }

  public async getTaskActivity(subject: string): Promise<TaskActivityEntry[]> {
    const agent = this.getAgent();

    if (
      !this.serverUrl ||
      !agent ||
      this.noServer ||
      this.isUnhostedSubject(subject)
    ) {
      throw new Error(
        'Task activity is available on a signed-in hosted drive.',
      );
    }

    // The server reads a large drive in pages, each bounded.
    const timeline: TaskActivityEntry[] = [];
    let after: string | undefined;

    do {
      const url = new URL('/task-activity', this.serverUrl);
      url.searchParams.set('subject', subject);
      if (after) url.searchParams.set('after', after);
      const headers = await signRequest(url.toString(), agent, {
        Accept: 'application/json',
      });
      const response = await fetch(url.toString(), { headers });
      if (!response.ok) throw new Error('Could not read task activity.');
      const page = (await response.json()) as {
        entries: TaskActivityEntry[];
        next?: string;
      };
      if (this.getAgent() !== agent)
        throw new Error('Task activity account changed.');
      timeline.push(...page.entries);
      after = page.next;
    } while (after);

    return timeline
      .sort(
        (a, b) =>
          b.envelopeSignedAt - a.envelopeSignedAt ||
          a.commitId.localeCompare(b.commitId),
      )
      .slice(0, 100);
  }

  /** Mapping from HTTP aliases to primary subjects (e.g. DIDs) */
  private aliases: Map<string, string> = new Map();

  /** List of resources that have parents that are not saved to the server, when a parent is saved it should also save its children */
  private batchedResources: Map<string, Set<string>> = new Map();

  /** Foreign origins whose direct fetch failed while the own server's
   *  `/path` proxy answered. Later fetches from them go straight to the
   *  proxy for the rest of the session: one failed request per origin, not
   *  one per term. */
  private _proxiedOrigins: Set<string> = new Set();

  /** Subjects with a gap-recovery fetch in flight. A delta that cannot apply
   *  triggers one full-state fetch; this stops a burst of unappliable deltas
   *  for the same subject from firing one fetch each. */
  private _gapRecoveries: Map<string, Promise<boolean>> = new Map();

  /** The updates that could not apply, per subject under recovery, to be
   *  replayed once a base is in place. */
  private _gapUpdates: Map<string, Uint8Array[]> = new Map();

  /**
   * Subjects whose in-memory Loro doc was rebuilt from JSON-AD alone, by a
   * local query that returns no snapshots. Such a doc holds the values but
   * none of the history: its ops are new, by a peer nobody else knows, so no
   * delta from the server or another tab can apply to it (#1905).
   *
   * Two consequences. It must not be written back to the local database,
   * where it would replace the real history the query read the values from.
   * A delta is replayed on the local history before anything asks the server.
   * Opening a query projection reads its stored snapshot. A legacy stored row
   * that itself has no snapshot does not need a second lookup.
   */
  private _withoutLoroHistory = new Map<string, 'projection' | 'stored'>();

  /** Subjects whose whole state a server answered with in this session; see
   *  {@link wasReadFromServer}. Keyed by resolved subject. */
  private _readFromServer = new Set<string>();

  /** Cached subjects already re-checked against the server this session:
   *  agents, and resources of a drive this device does not sync. See
   *  {@link fetchResourceWithLocalFallback}. */
  private _revalidated: Set<string> = new Set();

  /**
   * Subjects this store has destroyed — the in-memory half of the tombstone
   * {@link removeResource} writes to the local database.
   *
   * A destroy is not instantaneous for everyone who can answer a query. The
   * server's `/query` races the local index in `Collection.fetchPage`, and an
   * answer computed before the destroy landed can arrive after it. Until this
   * set existed, "this subject is deleted" was only ever held by
   * {@link hasPendingDestroy} — an outbox entry that is dropped the moment the
   * server acks — so every consumer of a live query kept its own copy:
   * `Collection` had `_removedSubjects`, `useChildren` had a `removedRef`,
   * each scoped to one instance. A consumer created after the delete (a folder
   * re-expanded, a second view on the same query) had no memory of it and put
   * the row back, and rendering that row asks the store for the resource,
   * which re-creates the entry the destroy had just removed and renders it as
   * an error.
   *
   * One fact, in one place, that every one of those paths reads instead.
   * Insertion-ordered and capped: the oldest entries are the least likely to
   * still be contradicted by an answer in flight, and an unbounded set in a
   * long-lived tab is its own bug.
   */
  private _destroyed: Set<string> = new Set();

  /**
   * When each slot in {@link _destroyed} was destroyed (Unix ms). Its ID comes
   * back when it is made again, so there state is only stale up to then.
   */
  private _slotDestroyedAt = new Map<string, number>();

  /** How many destroyed subjects {@link _destroyed} keeps. */
  private static readonly DESTROYED_LIMIT = 10_000;

  /** Current Agent, used for signing commits. Is required for posting things. */
  private agent?: Agent;
  /** Mapped from origin to websocket */
  private webSockets: Map<string, WSClient>;

  /** Optional WASM-backed client-side database running in a Web Worker. */
  private clientDb?: StoreDatabase;
  private unsubscribeClientDbOpen?: () => void;
  /** Whether one is on its way — see {@link expectClientDb}. */
  private clientDbExpected = false;
  /** Callbacks parked in {@link waitForClientDb} until the attach happens. */
  private clientDbWaiters = new Set<() => void>();
  /** The attached (or coming) database was created by this page load, see
   *  {@link setClientDbIsNew}. */
  private clientDbIsNew = false;
  /** Reads to release when the database turns out to be new. */
  private clientDbNewWaiters = new Set<() => void>();
  /** The list of a drive's top level was answered, or the request failed.
   *  @internal called by `Collection`. */
  public settleRootList: () => void = () => undefined;
  /** Resolves on the first {@link settleRootList}: what a first visit needs
   *  most from the network is in, so large downloads may start. */
  public readonly rootListSettled = new Promise<void>(resolve => {
    this.settleRootList = resolve;
  });
  /** Subjects whose write to the local database waits for the outbox to say
   *  whether an unsynced offline edit is stored there, see
   *  {@link writeToClientDb}. */
  private deferredClientDbWrites = new Set<string>();
  /**
   * Single durable queue replacing the old `dirtyForSync` Set +
   * `atomic.dirtyForSync` + `atomic.offline.<subject>` quartet.
   * Constructor callback re-emits `SyncStatusChanged` so subscribers
   * see queue-size changes without a manual `markDirtyForSync` call.
   */
  public readonly outbox: LocalOutbox = new LocalOutbox(
    () => {
      this.emitSyncStatus();
      this.scheduleOutboxDrain();
      this.flushDeferredClientDbWrites();
    },
    subject => {
      const drive = this.driveOfSubject(subject);
      const route = this.routeOf(drive);
      if (route.at === 'local' || !this.hasServer || this.commitTransport)
        return { drive };

      return {
        drive,
        queuedFor: route.at === 'server' ? route.url : this.serverUrl,
      };
    },
  );
  private outboxDrainTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * Macrotask-debounced auto-drain. Every local Loro op (`set`,
   * `loroSetProperty`, etc.) marks the subject dirty via
   * `outbox.markDirty`; we schedule a drain on the NEXT macrotask
   * so a burst of `set()` calls in one logical save boundary
   * coalesces into one drain pass.
   *
   * Why setTimeout and not queueMicrotask: microtasks run between
   * every `await` point, which means `await resource.set('a'); await
   * resource.set('b')` would drain after `a` (splitting the save
   * into two commits). setTimeout(0) defers past all current sync
   * + microtask work to the next macrotask cycle.
   *
   * Post-drain re-check: if entries remain after the drain completes
   * (typing during the `await postCommit` round-trip leaves the
   * subject dirty — see `hasOpsPastSaveCursor` in
   * `drainOutboxSubject`), schedule another drain so the new ops
   * land instead of stranding until the next user keystroke.
   */
  private scheduleOutboxDrain(): void {
    if (!this.canCommit && !this.driveServerResolver) return;
    // A trapped Loro instance can't sign anything until the page reloads, so
    // the drain returns at once. Re-arming here would spin on setTimeout(0).
    if (isLoroPoisoned()) return;
    if (this.outbox.size === 0) return;
    if (!this.getAgent()) return;
    // Wake when the soonest entry is due (0 = due now), honoring per-entry
    // backoff. Always (re)schedule to the soonest time rather than bailing on
    // an existing timer: a fresh edit (due now) must not wait behind a failing
    // entry's backoff window, and a drain that skipped only-backing-off entries
    // must still re-arm so they retry when due.
    const dueAt = this.outbox.nextDueAt(subject =>
      this.canCommitSubject(subject),
    );

    // `undefined` means nothing is drainable (e.g. every entry is blocked on an
    // unrecoverable 401). Don't arm a timer — those wait for a fresh edit.
    if (dueAt === undefined) {
      if (this.outboxDrainTimer) clearTimeout(this.outboxDrainTimer);
      this.outboxDrainTimer = undefined;

      return;
    }

    const delay = Math.max(0, dueAt - Date.now());
    if (this.outboxDrainTimer) clearTimeout(this.outboxDrainTimer);
    this.outboxDrainTimer = setTimeout(() => {
      this.outboxDrainTimer = undefined;
      if (!this.canCommit && !this.driveServerResolver) return;
      void this.syncDirtyResources().catch(() => undefined);
    }, delay);
  }
  /**
   * Whether the Store has an active connection to the server.
   * Driven by WebSocket open/close events. When false, commits are stored
   * locally and synced when the connection is restored.
   */
  /** Pages of unsynced drives' collections the server has answered. Its
   * members were written to the local DB as they loaded and live updates keep
   * it current while connected, so the local answer is whole from then on.
   * Cleared on reconnect, as what happened during a drop never arrived. Lives
   * here so `collection.ts` needs no runtime import of the store. */
  readonly collectionPagesAnsweredByServer = new Set<string>();
  private _serverConnected = false;
  private _serverConnectionError: string | undefined;
  private driveSyncs = new Map<string, DriveSyncRecord>();
  /**
   * Saves that a UI layer has scheduled (e.g. `useValue`'s commit
   * debounce) but whose `save()` hasn't run yet. During that window the
   * edit is only in memory — not in the outbox, not `isSaving` — so
   * without this counter `getSyncStatus()` reports fully-synced while a
   * write is still pending in a timer, and a reload loses it. See
   * `planning/completed/outbox-drain-data-loss-race.md`.
   */
  private _scheduledSaves = 0; // Legacy callers without a resource handle.
  private _commitLog: CommitLogEntry[] = [];
  /**
   * Commit-log entry id → that commit's `loroUpdate`, kept only while the
   * entry is in the (capped) log, so {@link getCommitPropertySummaries} can
   * diff it when the Sync page asks.
   */
  private _commitLogUpdates = new Map<string, Uint8Array>();
  /** Entry id → property summaries already computed for it. */
  private _commitLogSummaries = new Map<
    string,
    CommitLogPropertySummary[] | undefined
  >();

  private eventManager = new EventManager<StoreEvents, StoreEventHandlers>();

  /**
   * Subjects that were just manually created via {@link notifyResourceManuallyCreated},
   * keyed to the timestamp of the notification. Late `useEffect` subscribers
   * miss the fire-and-forget event when navigation completes faster than the
   * new component mounts; they read this map via {@link consumeRecentlyCreated}
   * to learn the resource is fresh.
   */
  private recentlyCreatedSubjects: Map<string, number> = new Map();

  private readonly indexSubscriptions = new Map<string, number>();

  /** @internal Reopen only explicit network subscriptions after reconnect. */
  public getIndexSubscriptions(): string[] {
    return [...this.indexSubscriptions.keys()].filter(drive =>
      this.isLiveSyncedDrive(drive),
    );
  }

  private vectorIndexingSubscribers = new Map<
    string,
    Set<IndexingStatusCallback>
  >();

  private client: Client;
  public readonly requireOnlineWrites: boolean;
  private commitTransport: CommitTransport | undefined;
  /** See {@link StoreOpts.noServer}. */
  public readonly noServer: boolean;
  /** See {@link StoreOpts.inMemory}. */
  public readonly inMemory: boolean;
  /** See {@link StoreOpts.acceptAgentLogs}. */
  public readonly acceptAgentLogs: boolean;
  private readonly runsServer: (url: string) => boolean;

  /** Whether this Store has a server of its own: a `serverUrl`, and not `noServer`. */
  public get hasServer(): boolean {
    return !this.noServer && !!this.serverUrl;
  }

  /**
   * Whether a read of `subject` can go to the network. Without a server of
   * its own a Store can still read an `https` subject from its own origin,
   * but an `atomic:` or `did:ad:` subject has nowhere to go: what is in
   * memory or in the client database is all there is. Neither has one whose
   * drive another server keeps, unless the read names a `drive` with a known
   * server: it then goes to that one.
   */
  private canFetch(subject: string, drive?: string): boolean {
    if (this.noServer) return false;

    if (
      isAtomicIdentifier(subject) &&
      !this.driveServerResolver &&
      this.livesElsewhere(this.driveOfSubject(subject)) &&
      !(drive && this.routeOf(drive).at === 'server')
    )
      return false;

    return !!this.serverUrl || /^https?:\/\//.test(subject);
  }

  public constructor(opts: StoreOpts = {}) {
    this.requireOnlineWrites = opts.requireOnlineWrites ?? false;
    this.commitTransport = opts.commitTransport;
    this.noServer = opts.noServer ?? false;
    this.inMemory = opts.inMemory ?? false;
    this.acceptAgentLogs = opts.acceptAgentLogs ?? false;
    this.runsServer = opts.runsServer ?? (() => true);
    initOntologies();
    this._resources = new Map();
    this.webSockets = new Map();
    this.subscribers = new Map();

    if (opts.serverUrl) {
      this.setServerUrl(opts.serverUrl, {
        connect: !this.noServer && (opts.connect ?? true),
      });
    }

    if (opts.agent) this.setAgent(opts.agent);

    // Initialize drive from localStorage if available.
    // No fallback to `serverUrl`: a bare host URL is not a real drive
    // subject — it carries no resources of its own, and the server's
    // `SYNC_VV` handler used to walk every `Tree::Resources` row
    // trying to enumerate "what's in" that pseudo-drive (the non-DID
    // branch in `lib/src/sync/engine.rs::collect_drive_subjects`).
    // `undefined` = no drive selected; the WS `handleOpen` skips
    // `startVVSync` when this is `undefined`, leaving the per-conn
    // actor free for the GET that almost always follows on share-
    // link / welcome-page cold opens.
    //
    // A stored *bare origin* (`https://host`) is not a drive — that used
    // to be the pre-DID stand-in for "no workspace selected". A stored
    // HTTP URL *with a path* is a real legacy drive subject and is
    // restored; `setDrive` will not treat it as a server switch.
    let storedDrive: string | undefined = undefined;

    if (typeof window !== 'undefined') {
      try {
        const raw = localStorage.getItem('drive');

        if (raw) storedDrive = JSON.parse(raw);
      } catch {
        // ignore corrupt value, or storage that is blocked
      }
    }

    if (
      typeof storedDrive === 'string' &&
      storedDrive &&
      (Client.isHttpDriveSubject(storedDrive) ||
        !(
          storedDrive.startsWith('http://') ||
          storedDrive.startsWith('https://')
        ))
    ) {
      this.drive = storedDrive;
    } else {
      this.drive = undefined;
    }

    // Unhosted drives (e.g. the demo workspace) survive reloads: their
    // resources live in OPFS, so the routing decisions that keep them off
    // the wire must be restored before any save/subscribe runs.
    // Native stores read their embedded node, including drives an older UI
    // registered as browser-only after a Vault restore.
    if (!this.requireOnlineWrites && typeof window !== 'undefined') {
      this.unhostedDrives = this.readUnhostedDrives();
      const ref = new WeakRef(this);

      function onStorage(event: StorageEvent) {
        const store = ref.deref();
        if (!store) return window.removeEventListener('storage', onStorage);
        const key = event.key;

        if (!key || key.startsWith(DRIVE_HOST_PREFIX)) {
          const before = [...store.driveServers];
          store.driveServers.clear();

          for (const [drive, url] of before) {
            const next = store.getKnownDriveServer(drive);
            if (next && next !== url) store.moveQueuedEdits(drive, next);
          }
        } else if (!isUnhostedDrivesKey(key)) return;

        if (key && isUnhostedDrivesKey(key)) {
          const previous = store.unhostedDrives;
          store.unhostedDrives = store.readUnhostedDrives();

          for (const drive of store.unhostedDrives) {
            if (previous.has(drive)) continue;
            store.driveSyncs.delete(drive);
            store.getDefaultWebSocket()?.unsubscribeFromDrive(drive);
          }
        }

        store.emitSyncStatus();
        store.scheduleOutboxDrain();
      }

      window.addEventListener?.('storage', onStorage);
    }

    this.client = new Client(this.injectedFetch);
    this.client.paceListener = ms => this.reportServerPace(ms);

    // Rehydrate the commit log from the outbox so the Sync page
    // shows what's queued instead of "No activity recorded" after
    // a reload. The outbox itself is already populated by its
    // constructor — that handles both the new `atomic.outbox` key
    // and the one-shot migration from the legacy
    // `atomic.dirtyForSync` + `atomic.offline.<subject>` shape.
    for (const entry of this.outbox.pending()) {
      this.hydrateCommitLogFromOutbox(entry);
    }

    // We need to bind this method because it is passed down by other functions
    this.getAgent = this.getAgent.bind(this);
    this.setAgent = this.setAgent.bind(this);
  }

  /** All the resources of the store */
  public get resources(): Map<string, Resource> {
    return this._resources;
  }

  /** Inject a custom fetch implementation to use when fetching resources over http */
  public injectFetch(fetchOverride: Fetch) {
    this.injectedFetch = fetchOverride;
    this.client.setFetch(fetchOverride);
  }

  /**
   * Set the database for local indexed queries and resource caching.
   * The worker runs the WASM ClientDb in a background thread.
   * Call this after constructing the Store — the worker initializes lazily.
   */
  /**
   * Declare that a local database is being attached, before it is ready to
   * attach. `initClientDb` derives the agent's database name and unwraps its
   * key before it can call {@link setClientDb}, and React renders (and starts
   * fetching) in the meantime — so a fetch in that window has to be able to
   * tell "no local database in this app" from "not attached yet". Only the
   * former should conclude a resource isn't stored locally.
   *
   * Call it synchronously at app start, and only when a database really is
   * coming: an app that opts out never waits.
   */
  public expectClientDb(): void {
    this.clientDbExpected = true;
    // The outbox lives in that database: until it attaches, the queue may be
    // missing entries only the database holds.
    this.outbox.expectDatabase();
    void this.bindOutboxDatabase();
  }

  /**
   * Move the current agent's outbox into the attached client database (see
   * `LocalOutbox.attachDatabase`), or settle for the localStorage queue when
   * none arrives or it cannot open. Safe to call repeatedly: the outbox
   * ignores a database it already holds, and a call that an identity change
   * or a newer database overtook stops.
   */
  private async bindOutboxDatabase(): Promise<void> {
    const agent = this.agent?.subject;
    const attached = await this.waitForClientDb(CLIENT_DB_ATTACH_GRACE);

    if (this.agent?.subject !== agent) return;

    const db = this.clientDb;

    if (!attached || !db || !isOutboxDatabase(db)) {
      // Nothing to move into (yet). A later `setClientDb` binds it then. A
      // database that cannot hold the queue never will: the localStorage queue
      // is complete.
      if (!db || !isOutboxDatabase(db)) this.outbox.databaseUnavailable(agent);

      return;
    }

    // Reads can fall back after the short init budget; a save still needs
    // its atomic resource+queue checkpoint, so give the ongoing open time.
    let ready = await db.waitForInit();

    if (!ready && typeof db.whenOpen === 'function') {
      ready = await db.whenOpen(OUTBOX_DATABASE_OPEN_WAIT_MS);
    }

    if (this.agent?.subject !== agent || this.clientDb !== db) return;

    if (!ready) {
      this.outbox.databaseUnavailable(
        agent,
        new Error('The save queue is unavailable in local storage'),
      );

      return;
    }

    const added = await this.outbox.attachDatabase(agent, db);

    for (const entry of added) this.hydrateCommitLogFromOutbox(entry);

    await this.findDrivesOfOldEntries(db);
    this.scheduleOutboxDrain();
  }

  /** Older builds queued edits without their drive. Read it from the stored
   *  documents, so an edit does not wait until somebody opens that document. */
  private async findDrivesOfOldEntries(db: StoreDatabase): Promise<void> {
    const property = 'https://atomicdata.dev/properties/drive';
    const agent = this.agent;
    const own = agent?.subject && agentKeyOf(agent.subject);

    for (const { subject, drive } of this.outbox.pending()) {
      if (drive || subject.startsWith('_new:')) continue;
      if (this.agent !== agent) return;

      let current = subject;

      try {
        for (let depth = 0; depth < 64; depth++) {
          // A profile has no parent: it goes where the personal drive lives.
          // The server in use now may be another account's.
          if (agent && isAgentSubject(current) && agentKeyOf(current) === own) {
            const personal = await withDeadline(
              this.resolvePrivateDriveSubject(agent),
              LEGACY_FETCH_DEADLINE_MS,
              undefined,
            );
            if (personal && this.agent === agent)
              this.outbox.setDrive(subject, this.normalizeSubject(personal));
            break;
          }

          const { jsonAd } = await db.getResourceWithSnapshot(current);
          if (!jsonAd) break;
          const values = JSON.parse(jsonAd);
          const parent = values[property] ?? values[core.properties.parent];

          if (typeof parent !== 'string' || !parent || values[property]) {
            this.outbox.setDrive(
              subject,
              this.normalizeSubject(values[property] ?? current),
            );
            break;
          }

          current = this.normalizeSubject(parent);
        }
      } catch (e) {
        console.warn('[Store] no drive found for a queued edit:', subject, e);
      }
    }
  }

  /**
   * Resolves `true` once a ClientDb is attached, `false` if none arrives
   * within `timeoutMs` — or immediately, if none was ever expected.
   *
   * Public because the attach lands a few hundred ms after boot and a few
   * hundred ms after each agent change, and anything that needs the local
   * database right after sign-in (a vault restore, a first backup) would
   * otherwise read `getClientDb()` as "this app has no database".
   */
  public waitForClientDb(
    timeoutMs: number = CLIENT_DB_ATTACH_GRACE,
  ): Promise<boolean> {
    if (this.clientDb) return Promise.resolve(true);
    if (!this.clientDbExpected) return Promise.resolve(false);

    return new Promise<boolean>(resolve => {
      const done = () => {
        clearTimeout(timer);
        this.clientDbWaiters.delete(done);
        resolve(true);
      };

      const timer = setTimeout(() => {
        this.clientDbWaiters.delete(done);
        resolve(false);
      }, timeoutMs);

      this.clientDbWaiters.add(done);
    });
  }

  /**
   * Declare that the database being attached did not exist before this page
   * load. It has nothing to answer a first visit with, so reads go to the
   * server without waiting for it to open (see {@link serverAnswersFirst}).
   * Belongs to the current agent's database: changing either forgets it.
   */
  public setClientDbIsNew(isNew: boolean): void {
    this.clientDbIsNew = isNew;
    if (!isNew) return;

    for (const release of [...this.clientDbNewWaiters]) release();
  }

  /**
   * Whether a read of `subject` in `drive` asks the server before the local
   * database: only while that database is new and the drive has not synced
   * into it yet. A returning visitor's database answers first, as always.
   */
  public serverAnswersFirst(
    subject: string,
    drive: string | undefined = this.drive,
  ): boolean {
    return (
      this.clientDbIsNew &&
      this.canFetch(subject) &&
      // An origin without a node answers with the app's HTML.
      this.serverUrlWithoutSocket !== this.serverUrl &&
      !this.hasCompletedDriveSyncFor(drive) &&
      !this.outbox.hasPending(this.resolveSubject(subject)) &&
      !this.isUnhostedSubject(subject) &&
      !(drive && this.isUnhostedDrive(drive))
    );
  }

  /** `work`, a wait for the local database, or `undefined` as soon as that
   *  turns out to be new and `answersFirst` (a {@link serverAnswersFirst}) says
   *  that the server can be asked instead. */
  public async unlessServerFirst<T>(
    work: Promise<T>,
    answersFirst: () => boolean,
  ): Promise<T | undefined> {
    let release: () => void = () => undefined;
    const released = new Promise<undefined>(resolve => {
      release = () => answersFirst() && resolve(undefined);
    });
    this.clientDbNewWaiters.add(release);

    try {
      return await Promise.race([work, released]);
    } finally {
      this.clientDbNewWaiters.delete(release);
    }
  }

  public setClientDb(clientDb: StoreDatabase | undefined): void {
    // `initClientDb` calls this three times per page load (eager,
    // post-init, post-init-error) to refresh sync status. Only the
    // first call introduces a new worker; the others just want
    // `emitSyncStatus`.
    const attached = !!clientDb && clientDb !== this.clientDb;

    if (clientDb !== this.clientDb) {
      if (this.clientDb) {
        this.resetDriveSyncs();
        this.clientDbIsNew = false;
      }

      this.reads.attach(clientDb);
      this.unsubscribeClientDbOpen?.();
      this.unsubscribeClientDbOpen = undefined;

      if (clientDb && typeof clientDb.onOpenStateChange === 'function') {
        this.unsubscribeClientDbOpen = clientDb.onOpenStateChange(open => {
          if (this.clientDb !== clientDb) return;

          if (open) {
            // Even an open after a write timed out must recover the queue.
            // Mark it incomplete before releasing any asynchronous readers.
            this.outbox.expectDatabase();
            void this.bindOutboxDatabase();
          } else {
            this.outbox.databaseUnavailable(
              this.agent?.subject,
              new Error('The save queue is unavailable in local storage'),
            );
          }

          this.emitSyncStatus();
        });
      }
    }

    this.clientDb = clientDb;

    if (isOutboxDatabase(clientDb)) this.outbox.expectDatabase();

    // Release fetches that started before the attach and would otherwise be
    // about to fail a resource this database can answer for.
    if (clientDb) {
      for (const waiter of [...this.clientDbWaiters]) waiter();
      void this.bindOutboxDatabase();
    }

    // Everything the server delivered while nothing was attached is in memory
    // only; this is the first moment it can be written.
    if (attached) this.flushPendingClientDbWrites();

    this.emitSyncStatus();
  }

  /**
   * The drive a resource belongs to — the root of its `parent` chain,
   * resolved against the in-memory store.
   */
  private driveOf(subject: string): string {
    let current = subject;
    const seen = new Set<string>();

    for (let i = 0; i < 64; i++) {
      if (seen.has(current)) break;

      seen.add(current);
      const parent = this.resources.get(current)?.get(core.properties.parent);

      if (typeof parent !== 'string' || !parent || parent === current) {
        return current;
      }

      current = this.normalizeSubject(parent);
    }

    return current;
  }

  /** Unhosted drives: no server hosts them (e.g. the demo workspace, or any
   *  drive made without a node). That says nothing about other copies: Cloud
   *  Vault can back them up and browser peers or Iroh can sync them between
   *  devices. Their resources are fully functional locally — OPFS persistence,
   *  commit history, presence — but never touch a server: no outbox
   *  drains, no websocket subscriptions, no server fetches. Persisted
   *  to localStorage so a reload keeps treating them as unhosted. */
  private unhostedDrives = new Set<string>();
  /** Files in chunks of which a server has every chunk: `<origin> <hash>`. */
  private deliveredFiles = new Set<string>();

  /** Mark a drive as unhosted. Must be called BEFORE the drive's first
   *  `save()` — registration is what routes saves away from the outbox.
   *
   *  Normalized on the way in, because every reader normalizes before it
   *  looks (`isUnhostedDrive`, `isUnhostedSubject`): a caller's trailing
   *  slash or `did:ad:` spelling would otherwise store a key nothing finds. */
  public registerUnhostedDrive(drive: string): void {
    if (this.requireOnlineWrites) return;

    const normalized = this.normalizeSubject(drive);

    this.unhostedDrives.add(normalized);
    this.persistUnhostedDrive(normalized, true);
  }

  private keepLocalAfterDisconnect(drive: string): void {
    this.registerUnhostedDrive(drive);
    if (
      typeof window !== 'undefined' &&
      !this.readUnhostedDrives().has(this.normalizeSubject(drive))
    )
      throw new Error(
        'The local drive choice could not be stored. Pending changes are still queued.',
      );
  }

  /** The drive a subject belongs to. A queued edit remembers it, so this also
   *  answers for a document that was deleted or is not loaded. */
  public driveOfSubject(subject: string): string {
    const key = this.normalizeSubject(subject);
    const queued = this.outbox.getEntry(key)?.drive;
    if (queued) return queued;
    const drive = this.getResolved(key)?.get(
      'https://atomicdata.dev/properties/drive',
    );

    return typeof drive === 'string' && drive
      ? this.normalizeSubject(drive)
      : this.normalizeSubject(this.driveOf(key));
  }

  /**
   * The drive a new child of `parent` belongs to, `undefined` when that cannot
   * be found out. Goes by the `parent` chain, loading what is not in memory
   * from the local database or else the server: the drive is signed into the
   * child's identity, so the id of a folder must never pass for one.
   */
  public async driveForChildOf(parent: string): Promise<string | undefined> {
    const localCopy = (subject: string) =>
      withDeadline<Resource | undefined>(
        this.getLocalResource(subject),
        this.localReadDeadlineMs(),
        undefined,
      );
    const seen = new Set<string>();
    let current = this.normalizeSubject(parent);

    while (!seen.has(current)) {
      seen.add(current);
      let ancestor = this.getResolved(current);

      if (!ancestor?.get(DRIVE_PROP)) {
        // The server's own root, the parent when none was given.
        if (this.sameSubject(current, this.serverUrl)) return current;
        ancestor =
          (await localCopy(current)) ??
          (await this.getResource(current).catch(() => undefined));

        if (!ancestor?.isReady()) {
          return this.unhostedDrives.has(current) ||
            this.sameSubject(current, this.drive)
            ? current
            : undefined;
        }
      }

      const stamp = ancestor.get(DRIVE_PROP);

      if (typeof stamp === 'string' && stamp) {
        const drive = this.normalizeSubject(stamp);
        if (drive === current) return drive;

        // Older versions stamped a folder here when the parent was not loaded.
        // Look at what it names when that costs no request.
        if (!(await localCopy(drive))) return drive;
        current = drive;
        continue;
      }

      if (ancestor.hasClasses(server.classes.drive)) return current;
      const next = ancestor.get(core.properties.parent);

      if (typeof next !== 'string' || !next) {
        // The top of its own tree, unless only a part of it was loaded.
        return ancestor.get(core.properties.incomplete) ? undefined : current;
      }

      current = this.normalizeSubject(next);
    }

    return undefined;
  }

  private sameSubject(subject: string, other: string | undefined): boolean {
    return !!other && this.normalizeSubject(other) === subject;
  }

  /**
   * Whether the server in use refuses `drive` outright because it does not
   * host it: a managed node answering "not enrolled" to our pushes, seen
   * either on the last drive sync or on a parked outbox entry of that drive.
   */
  public isDriveRefusedByServer(drive: string | undefined): boolean {
    if (!drive || this.isUnhostedDrive(drive)) return false;

    const normalized = this.normalizeSubject(drive);
    const error = this.driveSyncs.get(normalized)?.error;
    if (error && isNotEnrolledRefusal(error.message, error.code)) return true;

    return this.outbox
      .pending()
      .some(
        entry =>
          isNotEnrolledRefusal(entry.lastAttemptError, entry.lastAttemptCode) &&
          this.driveOfSubject(entry.subject) === normalized,
      );
  }

  /** Whether the refusal of `drive` is an owner-mode server's, read from the
   *  thrown `error` or, for a queued save, from the drive's sync error and
   *  outbox entries. */
  private isDriveRefusedByOwnerModeServer(
    drive: string,
    error: unknown,
  ): boolean {
    if (!this.isDriveRefusedByServer(drive)) return false;
    if (
      isOwnerModeRefusal(
        error instanceof Error ? error.message : String(error),
        error instanceof AtomicError ? error.code : undefined,
      )
    )
      return true;

    const normalized = this.normalizeSubject(drive);
    const syncError = this.driveSyncs.get(normalized)?.error;
    if (syncError && isOwnerModeRefusal(syncError.message, syncError.code))
      return true;

    return this.outbox
      .pending()
      .some(
        entry =>
          isOwnerModeRefusal(entry.lastAttemptError, entry.lastAttemptCode) &&
          this.driveOfSubject(entry.subject) === normalized,
      );
  }

  /** Switch this client to browser-only sync after verifying its local copy.
   * Does not delete data from the server or alter other devices' configuration.
   *
   * The three preconditions each get their own message. They used to share
   * "Open this drive with local storage available before disconnecting", which
   * is only true for one of them: someone signed out, or on a server this
   * client holds no socket for, was told to do something they had already done
   * and given nothing to act on.
   *
   * A refusing server cannot supply an inventory. Verify at least the local
   * root and every queued edit before removing that drive's refused entries.
   * A queued delete is already carried out here, so it needs no local copy.
   *
   * What this device does not hold yet is downloaded first, reported through
   * `onProgress`: a drive opened on a new device is filled in as it is
   * browsed, and refusing with "not fully stored" left the person to guess
   * how to get the rest. */
  public async makeDriveLocal(
    drive: string,
    options: { onProgress?: (progress: DriveDownloadProgress) => void } = {},
  ): Promise<void> {
    const normalized = this.normalizeSubject(drive);
    const agent = this.getAgent();

    if (!agent) throw new Error('Sign in before disconnecting this drive.');
    if (this.requireOnlineWrites)
      throw new Error('This device manages drives through its local node.');
    const serverUrl = this.serverUrl;
    const belongs = (entry: OutboxEntry) =>
      this.driveOfSubject(entry.subject) === normalized;
    const busy = () =>
      this.activeDriveSync(normalized) ||
      this.activeDriveSync('') ||
      this._scheduledSaves > 0 ||
      this.saveStatus.hasActiveSaveIn(
        subject => this.driveOfSubject(subject) === normalized,
      );

    // The local database attaches a few hundred ms after boot and again after
    // every agent change, so a click inside that window found no database at
    // all. Wait for the attach rather than refusing. `waitForInit` and not
    // `isReady`, because the latter also demands the bootstrap seed and
    // nothing below reads a bootstrap resource.
    await this.waitForClientDb();
    const db = this.getClientDb();

    if (!db || !(await db.waitForInit()))
      // Reached from creating a drive and from sharing, not only from the
      // Sync page's disconnect: name the cause, not a step the reader never
      // took.
      throw new Error(
        db?.initError?.message ??
          'This needs local storage in this browser, which is not available right now. Reload the page and try again.',
      );

    const changed = () =>
      this.getClientDb() !== db ||
      this.getAgent() !== agent ||
      this.serverUrl !== serverUrl ||
      this.livesElsewhere(normalized);
    if (changed())
      throw new Error(
        'Connect to this drive’s server before disconnecting it.',
      );

    if (this.isDriveRefusedByServer(drive)) {
      const queued = this.outbox.pending().filter(belongs);
      await db.flush();
      const subjects = new Set([
        normalized,
        ...queued
          .filter(entry => !entry.signedDestroy)
          .map(entry => this.normalizeSubject(entry.subject)),
      ]);
      const hashes = await localAttachmentHashes(db, [...subjects]);

      for (const hash of hashes) {
        const bytes = await db.getBlob(hash);
        if (
          !bytes ||
          bytesToHex(await db.blake3Hash(bytes)) !== bytesToHex(hash)
        )
          throw new Error(
            'An attachment is missing from this device. Your pending changes are still queued.',
          );
      }

      if (
        changed() ||
        busy() ||
        !this.isDriveRefusedByServer(drive) ||
        this.outbox
          .pending()
          .some(entry => belongs(entry) && !queued.includes(entry))
      )
        throw new Error(
          'Wait for changes to finish syncing before disconnecting.',
        );

      this.keepLocalAfterDisconnect(drive);
      this.getDefaultWebSocket()?.unsubscribeFromDrive(drive);
      for (const entry of queued) this.outbox.discard(entry.subject);
      this.driveSyncs.delete(normalized);
      this.emitSyncStatus();

      return;
    }

    // Sockets are registered under whatever string opened them, which is not
    // always `serverUrl`, so fall back to the drive's origin exactly as
    // `promoteLocalDrive` does. An open one, at that: the inventory below is a
    // live request, and a socket that merely exists left `driveInventory` to fail
    // with "WebSocket is not open", which is not something a user can act on.
    const open = (candidate: WSClient | undefined) =>
      candidate?.readyState === WebSocket.OPEN ? candidate : undefined;
    const ws =
      open(this.getDefaultWebSocket()) ??
      open(this.getWebSocketForSubject(normalized));

    if (!ws)
      throw new AtomicError(
        'Connect to a server before disconnecting this drive.',
        ErrorType.Server,
      );

    // A drive opened during bootstrap can already have a reconciliation in
    // flight. Let it settle before taking either inventory. A changed identity,
    // blocked edit or new write during verification still fails the checks.
    if (busy()) {
      await new Promise<void>(resolve => {
        const finish = () => {
          off();
          clearTimeout(timer);
          resolve();
        };

        const off = this.on(StoreEvents.SyncStatusChanged, () => {
          if (
            !busy() ||
            changed() ||
            this.outbox.pending().some(entry => entry.blocked && belongs(entry))
          )
            finish();
        });
        const timer = setTimeout(finish, 10_000);
      });
    }

    const current = () => {
      if (changed() || busy() || this.outbox.pending().some(belongs))
        throw new Error(
          'Wait for changes to finish syncing before disconnecting.',
        );
    };

    current();
    // The caller's spelling goes to the socket and to the verification, not the
    // normalized one: `driveInventory` echoes the subjects it was asked about,
    // `completeLocalDriveCopy` matches the drive against them, and the drive-wide
    // SUB this later drops was sent under `getDrive()`'s own spelling, which is
    // not normalized either. `registerUnhostedDrive` normalizes for itself.
    //
    // The inventory names every subject and version the server holds, so what
    // this device lacks is downloaded here. Only the open drive is reconciled
    // in the background: creating a drive moves the home drive, which was
    // usually not open, and "retry after syncing" then waited for a sync that
    // was never going to run (ATOMIC-BROWSER-6M).
    const fetchers = {
      resources: (subjects: string[]) =>
        this.downloadIntoClientDb(ws, db, subjects, options.onProgress),
      blobs: (hashes: Uint8Array[]) => ws.fetchBlobs(hashes),
    };
    await completeLocalDriveCopy(
      db,
      drive,
      await ws.driveInventory(drive, ''),
      fetchers,
    );
    // A second inventory catches changes made while the first was completed.
    await completeLocalDriveCopy(
      db,
      drive,
      await ws.driveInventory(drive, ''),
      fetchers,
    );
    current();
    this.keepLocalAfterDisconnect(drive);
    ws.unsubscribeFromDrive(drive);
    this.emitSyncStatus();
  }

  /** Fetch `subjects` from the server in batches and write each into `db`,
   *  for {@link makeDriveLocal}, reporting how many are done through
   *  `onProgress`. A fetch lands in the local database through `addResource`
   *  already; the explicit write covers an answer that only confirmed what was
   *  in memory (an echo of our own commit is not written again), whose
   *  database copy can still be older. That this tab wrote the same state
   *  before proves nothing: tabs share the database. Failures are left for the verification
   *  that follows to count. */
  private async downloadIntoClientDb(
    ws: WSClient,
    db: StoreDatabase,
    subjects: string[],
    onProgress?: (progress: DriveDownloadProgress) => void,
  ): Promise<void> {
    const total = subjects.length;
    onProgress?.({ done: 0, total });

    for (let i = 0; i < total; i += DRIVE_DOWNLOAD_BATCH) {
      if (this.getClientDb() !== db) return;

      const batch = subjects.slice(i, i + DRIVE_DOWNLOAD_BATCH);
      let results: Array<Resource | Error>;

      try {
        results = await ws.fetchMany(batch);
      } catch (e) {
        console.warn('[Store] downloading drive resources failed:', e);

        return;
      }

      for (const result of results) {
        if (!(result instanceof Resource)) continue;
        this.lastPersisted.delete(result.subject);
        this.writeToClientDb(result);
      }

      onProgress?.({ done: i + batch.length, total });
    }

    await db.flush();
  }

  /** Forget an unhosted drive (e.g. after deleting a demo workspace),
   *  keeping the persisted registration set bounded. */
  public unregisterUnhostedDrive(drive: string): void {
    // Normalized to match what `registerUnhostedDrive` stored.
    const key = this.normalizeSubject(drive);
    if (!this.unhostedDrives.delete(key)) return;
    this.persistUnhostedDrive(key, false);
  }

  private readUnhostedDrives(): Set<string> {
    return new Set(
      readStoredUnhostedDrives().map(drive => this.normalizeSubject(drive)),
    );
  }

  /** Remember the unhosted drives across reloads. Full or blocked storage
   *  must not break the drive that was just registered, so a failure only
   *  costs the persistence. */
  private persistUnhostedDrive(drive: string, local: boolean): void {
    try {
      if (typeof localStorage !== 'undefined')
        updateStoredUnhostedDrive(drive, local, subject =>
          this.normalizeSubject(subject),
        );
    } catch (e) {
      console.warn('[Store] could not persist unhosted drives:', e);
    }
  }

  /** The unhosted drives of this browser, whoever they belong to. */
  public getUnhostedDrives(): string[] {
    return [...this.unhostedDrives];
  }

  public isUnhostedDrive(drive: string): boolean {
    // Normalized, like the write side: the set holds canonical keys, and a
    // caller may hold the `did:ad:` spelling or a trailing slash.
    return this.unhostedDrives.has(this.normalizeSubject(drive));
  }

  /**
   * Whether what this device holds of `drive` is all there is to read: no
   * server hosts the drive, or none is known and there is none at `serverUrl`.
   * That last kind is not marked unhosted: a drive that came from another
   * device can have a server this one has not heard of, so its edits stay
   * queued.
   */
  public readsLocally(drive: string): boolean {
    if (this.noServer || this.isUnhostedDrive(drive)) return true;
    const route = this.routeOf(drive);

    return !this.runsServer(
      route.at === 'server' ? route.url : this.getServerUrl(drive),
    );
  }

  /** {@link readsLocally} for the drive `subject` is in. */
  private readsSubjectLocally(subject: string): boolean {
    return (
      this.isUnhostedSubject(subject) ||
      (isAtomicIdentifier(subject) &&
        this.readsLocally(this.driveOfSubject(subject)))
    );
  }

  /**
   * True when `subject` is an HTTP(S) URL whose origin is not this
   * store's home server. Opening that resource must not move the
   * session: fetch it from its own origin, keep `serverUrl` here.
   */
  public isForeignOriginSubject(subject: string): boolean {
    if (!subject.startsWith('http://') && !subject.startsWith('https://')) {
      return false;
    }

    try {
      return new URL(subject).origin !== new URL(this.serverUrl).origin;
    } catch {
      return false;
    }
  }

  /**
   * Live SUB / SYNC_VV / presence go to the home server. Skip drives it
   * cannot serve: unhosted workspaces, and HTTP drives that live on
   * another origin (fetched cross-origin, never subscribed here).
   */
  public isLiveSyncedDrive(drive: string): boolean {
    return (
      !!drive &&
      this.routeOf(drive).at !== 'local' &&
      !this.livesElsewhere(drive) &&
      !this.isForeignOriginSubject(drive)
    );
  }

  /** Whether live edits for a document can go over the current socket. */
  public isLiveSyncedSubject(subject: string): boolean {
    return (
      !this.isUnhostedSubject(subject) &&
      this.isLiveSyncedDrive(this.driveOfSubject(subject))
    );
  }

  /**
   * Switch an unhosted drive to the connected node after it confirms the
   * upload. Admission (for example enrollment on a managed node) is the
   * caller's responsibility.
   */
  public async promoteLocalDrive(drive: string): Promise<void> {
    if (!this.isUnhostedDrive(drive)) return;
    if (!this._serverConnected)
      throw new AtomicError(
        'Connect to a server before syncing this drive.',
        ErrorType.Server,
      );
    await this.syncDriveToServerAndVerify(drive);
  }

  /**
   * Put the signed-in agent's profile (name, picture) on the server that hosts
   * their personal drive.
   *
   * Onboarding without a node keeps the agent resource unhosted next to the
   * drive. When that drive is later hosted, only the drive is promoted, so the
   * agent stayed behind: the node held a bare agent it made itself, and other
   * devices and collaborators saw no name. Once the personal drive is no
   * longer unhosted the agent resource is lifted too, merged with whatever
   * the node holds (Loro merges the two documents; neither replaces the
   * other) and pushed. Safe to call repeatedly: it does nothing unless the
   * agent is still registered unhosted while its drive is hosted.
   */
  public async publishAgentProfile(): Promise<void> {
    const agent = this.getAgent();
    if (!agent?.subject || this.noServer || !this._serverConnected) return;

    const subject = this.normalizeSubject(agent.subject);
    if (!this.unhostedDrives.has(subject)) return;

    const personal = await this.resolvePrivateDriveSubject(agent);
    if (!this.isLiveSyncedDrive(personal)) return;
    if (this.getAgent()?.subject !== agent.subject) return;

    // Lifted for the duration of the push only: `save()` skips the server for
    // an unhosted subject. Registered again unless the push went through, so
    // a profile that was not loaded yet, or a node that could not be reached,
    // is tried again on the next connection instead of being given up on.
    this.unregisterUnhostedDrive(subject);
    let published = false;

    try {
      if (this.resources.get(subject)?.isReady()) {
        // Merge in the node's copy first, so the push builds on its history.
        await this.fetchResourceFromServer(subject, { noWebSocket: true });
        const profile = this.resources.get(subject);

        if (profile?.isReady() && this.getAgent()?.subject === agent.subject) {
          // A commit carrying the whole document: everything signed so far
          // stayed on this device, and the node's own bare agent has none of
          // those ops.
          profile.clearLoroSaveCursor();
          profile.markDirty();
          await profile.save();
          published = true;

          // Files made while the profile was unhosted (the picture, with
          // the profile as parent) were never queued: send them too.
          for (const child of [...this.resources.values()]) {
            if (
              child.isReady() &&
              child.subject !== subject &&
              this.normalizeSubject(
                String(child.get(core.properties.parent)),
              ) === subject
            ) {
              child.clearLoroSaveCursor();
              child.markDirty();
              await child.save();
            }
          }
        }
      }
    } catch (e) {
      console.warn('[Store] could not publish the agent profile:', e);
    }

    if (!published) this.registerUnhostedDrive(subject);
  }

  /**
   * Reconcile `drive` with the connected server and wait until that server's
   * inventory covers everything held locally (the drive root included).
   * Keep the previous route until the receiving socket confirms the copy.
   * Throws when the server does not catch up within `timeoutMs`.
   */
  public async syncDriveToServerAndVerify(
    drive: string,
    timeoutMs = 60_000,
  ): Promise<void> {
    const normalized = this.normalizeSubject(drive);
    const open = (candidate: WSClient | undefined) =>
      candidate?.readyState === WebSocket.OPEN ? candidate : undefined;
    const ws =
      open(this.getDefaultWebSocket()) ??
      open(this.getWebSocketForSubject(normalized));
    const db = this.getClientDb();

    if (!ws || !db) {
      throw new AtomicError(
        'Connect to a server before syncing this drive.',
        ErrorType.Server,
      );
    }

    const serverUrl = this.serverUrl;
    const agent = this.getAgent();
    const localOnly = this.isUnhostedDrive(normalized);
    const previousHost = this.getKnownDriveServer(normalized);

    const ensureCurrent = () => {
      if (
        this.serverUrl !== serverUrl ||
        this.getAgent() !== agent ||
        this.getClientDb() !== db ||
        ws.readyState !== WebSocket.OPEN ||
        (this.getDefaultWebSocket() ??
          this.getWebSocketForSubject(normalized)) !== ws ||
        this.isUnhostedDrive(normalized) !== localOnly ||
        (this.getKnownDriveServer(normalized) !== previousHost &&
          this.getKnownDriveServer(normalized) !== serverUrl)
      )
        throw new RequestCancelledError(
          'The drive, server or active account changed during transfer.',
        );
    };

    const deadline = Date.now() + timeoutMs;
    await this.outbox.whenHydrated();
    ensureCurrent();
    await this.deliverCreations(normalized, ws);

    let problem = 'The server has not received this drive yet.';
    const files = new Map<string, 'asked' | 'confirmed'>();
    this.movingDrive = normalized;

    try {
      while (Date.now() < deadline) {
        ensureCurrent();
        await ws.resyncDrive(normalized);
        await db.flush();
        ensureCurrent();

        const local = await db
          .getVersionVectorsForDrive(drive)
          .catch(() => undefined);
        const missing = local
          ? await this.missingOnServer(ws, drive, local)
          : 'The local copy of this drive could not be read.';
        ensureCurrent();

        if (missing || !local) {
          problem = missing;
        } else {
          const subjects = Object.keys(local);
          if (!subjects.some(id => this.normalizeSubject(id) === normalized))
            throw new Error('The local drive root is missing.');
          const hashes = await localAttachmentHashes(db, subjects);
          ensureCurrent();
          problem = await this.filesMissingOnServer(
            new URL(serverUrl).origin,
            hashes,
            files,
          );
          ensureCurrent();

          if (!problem) {
            this.setDriveServer(normalized, serverUrl);
            this.unregisterUnhostedDrive(normalized);
            if (this.drive && this.normalizeSubject(this.drive) === normalized)
              ws.subscribeToDrive();
            void this.publishAgentProfile();
            this.emitSyncStatus();
            // Edits that waited while the drive had no route to this server.
            this.scheduleOutboxDrain();

            return;
          }
        }

        await new Promise(resolve => setTimeout(resolve, 2_000));
      }
    } finally {
      this.movingDrive = undefined;
    }

    throw new AtomicError(
      `The server did not finish receiving this drive. ${problem}`,
      ErrorType.Server,
    );
  }

  /** The drive {@link syncDriveToServerAndVerify} is copying. */
  private movingDrive: string | undefined;

  /**
   * Whether only the outbox drain may send this document, as a signed commit.
   * A drive on its way to another server is the exception: its edits stay
   * queued for the server it has now, so the copy has to include them.
   */
  public isDrainOwned(subject: string): boolean {
    const entry = this.outbox.getEntry(subject);

    return (
      !!entry &&
      (!!entry.signedGenesis ||
        !!entry.signedDestroy ||
        !this.movingDrive ||
        this.movingDrive !== this.driveOfSubject(subject) ||
        !this.heldRoute(subject))
    );
  }

  /** Send the queued creations of `drive` over `ws`, before the drive has a
   *  route there. A document the server has never seen needs its signed first
   *  commit; everything else can follow with the copy. */
  private async deliverCreations(drive: string, ws: WSClient): Promise<void> {
    const waiting = () =>
      this.outbox
        .pending()
        .filter(entry => this.driveOfSubject(entry.subject) === drive);
    const creations = waiting().filter(entry => entry.signedGenesis);

    try {
      for (const entry of creations) this.transferring.set(entry, ws);
      if (waiting().length) await this.syncDirtyResources();

      if (
        waiting().some(
          entry => entry.signedGenesis || !this.heldRoute(entry.subject),
        )
      )
        throw new Error(
          'This drive still has undelivered changes. Retry after they finish syncing.',
        );
    } finally {
      for (const entry of creations) this.transferring.delete(entry);
    }
  }

  /** What `drive`'s server still lacks of the `local` versions, in words, or
   *  an empty string. */
  private async missingOnServer(
    ws: WSClient,
    drive: string,
    local: Record<string, Record<string, number>>,
  ): Promise<string> {
    try {
      // A first upload's reconcile can still be sending its root. Wait
      // for a readable root before asking the server for its inventory.
      await ws.fetch(drive);
      const remote = new Map(
        (await ws.driveInventory(drive, '')).map(item => [
          this.normalizeSubject(item.subject),
          item.vv,
        ]),
      );

      if (!remote.has(this.normalizeSubject(drive)))
        return 'The server is still missing this drive root.';

      const missing = Object.entries(local).filter(([subject, vv]) => {
        const have = remote.get(this.normalizeSubject(subject));

        // The profile of an app or access key in this drive. The server takes
        // it from that agent alone, so nothing this person sends can add it.
        if (this.isOtherAgent(subject, this.getAgent())) return false;

        return (
          !have ||
          Object.entries(vv).some(
            ([peer, counter]) => (have[peer] ?? 0) < counter,
          )
        );
      });

      return missing.length
        ? `The server is still missing ${missing.length} item(s).`
        : '';
    } catch (e) {
      return asError(e).message;
    }
  }

  /** Like {@link missingOnServer}, for files. The server asks for the files of
   *  documents it receives; one it still lacks on a second look is uploaded. */
  private async filesMissingOnServer(
    origin: string,
    hashes: Uint8Array[],
    seen: Map<string, 'asked' | 'confirmed'>,
  ): Promise<string> {
    let problem = '';
    let refused: unknown;

    await runBounded(hashes, FILE_CHECK_CONCURRENCY, async hash => {
      const key = bytesToHex(hash);
      if (seen.get(key) === 'confirmed' || refused) return;

      try {
        if (!(await this.client.hasBlob(origin, key))) {
          const bytes =
            seen.get(key) === 'asked' && (await this.clientDb?.getBlob(hash));
          seen.set(key, 'asked');

          if (!bytes) {
            problem ||= 'The server is still missing a file.';

            return;
          }

          await this.client.putBlob(origin, key, bytes);
        }

        seen.set(key, 'confirmed');
      } catch (e) {
        if (isDefiniteRefusal(e)) refused = e;
        problem = asError(e).message;
      }
    });

    if (refused) throw refused;

    return problem;
  }

  /**
   * Whether a subject belongs to an unhosted drive. Resolution mirrors
   * the server's rights check: the resource's stable `drive` propval
   * first, the in-memory parent chain as fallback. Best-effort — a
   * subject that isn't hydrated yet resolves through `driveOf` to
   * itself, so callers on cold paths should consult it AFTER local
   * (OPFS) hydration has run.
   */
  public isUnhostedSubject(subject: string): boolean {
    if (this.unhostedDrives.size === 0) return false;

    const normalized = this.normalizeSubject(subject);

    if (this.unhostedDrives.has(normalized)) return true;

    return (
      this.unhostedDrives.has(this.driveOfSubject(normalized)) ||
      this.unhostedDrives.has(this.normalizeSubject(this.driveOf(normalized)))
    );
  }

  private saveAcceptances = new WeakMap<
    Resource,
    { boundary: 'server-accepted' | 'host-accepted' }
  >();

  /** @internal Only updated when a transport actually accepts a save. */
  public getSaveAcceptance(resource: Resource) {
    return this.saveAcceptances.get(resource.__internalObject);
  }

  /** Returns the local database if one has been set (may still be initializing). */
  public getClientDb(): StoreDatabase | undefined {
    return this.clientDb;
  }

  public getCommitLog(): CommitLogEntry[] {
    return [...this._commitLog];
  }

  /**
   * Surface a hydrated outbox entry in `_commitLog` as a `pending` row
   * so the Sync page shows what's queued after a reload, not
   * "No activity recorded". Under sign-at-drain the outbox doesn't
   * hold a signed envelope (except for `signedGenesis`); the pending
   * row just records "this subject has unsynced edits."
   */
  private hydrateCommitLogFromOutbox(entry: OutboxEntry): void {
    if (entry.signedGenesis) {
      this.pushCommitLog(
        this.buildCommitLogEntry(entry.signedGenesis, 'outgoing', 'pending'),
        entry.signedGenesis.loroUpdate,
      );
    } else {
      this.pushCommitLog({
        timestamp: entry.enqueuedAt,
        direction: 'outgoing',
        status: 'pending',
        subject: entry.subject,
        destroy: false,
        hasLoroUpdate: true,
        summary: '(unsynced Loro edits)',
      });
    }
  }

  /**
   * Sync all queued writes to the server. Delegates to
   * {@link LocalOutbox.drain} which owns idempotency (concurrent
   * calls share the in-flight promise — the structural version of
   * the `5c168355` re-entrance fix).
   *
   * For each entry the outbox calls back into {@link drainOutboxSubject},
   * which exports the subject's Loro delta, signs one commit and posts it.
   */
  public async syncDirtyResources(): Promise<void> {
    if (isLoroPoisoned()) return;
    // Entries still in the database are invisible until it attaches. The
    // reconnect sequence refetches and reconciles after this resolves, and
    // must not do so over an offline edit the queue has not loaded yet.
    if (!this.getAgent()) return;
    await this.outbox.whenHydrated();

    if (this.outbox.size === 0 || !this.getAgent()) return;
    perfMark('store.syncDirtyResources.subjects', { count: this.outbox.size });
    this.emitSyncStatus();

    try {
      await this.outbox.drain({
        sort: this.sortOutboxEntries,
        tierOf: this.outboxTierOf,
        drainSubject: this.drainOutboxSubject,
        // The outbox records the refusal's message and code on the entry
        // before it calls any of these hooks.
        isTerminalError: (entry, e) =>
          isReadOnlyRefusal(e) ||
          isTerminalCommitError(
            entry.lastAttemptError ?? '',
            entry.lastAttemptCode,
          ),
        onTerminalDrop: (entry, e) => {
          if (isReadOnlyRefusal(e)) {
            this.undoRefusedWrite(entry).catch(error =>
              console.warn('Could not undo a refused change', error),
            );
            this.notifyError(e);

            return;
          }

          const msg = entry.lastAttemptError ?? '';

          // A redundant genesis (the resource already exists on the server)
          // or a write aimed at an immutable Commit is a benign bookkeeping
          // drop, not a lost write — see `isBenignTerminalCommitError`. Other
          // terminal drops may mean a genuinely lost edit, so those still
          // surface — silent discards are worse than visible recoveries there.
          if (isBenignTerminalCommitError(msg, entry.lastAttemptCode)) {
            console.debug(
              `Dropped unsyncable commit for ${entry.subject}: ${msg}`,
            );
          } else {
            this.notifyError(
              new Error(
                `Dropped stuck commit for ${entry.subject.slice(0, 60)}…: ${msg}`,
              ),
            );
          }

          // Best-effort: refetch the resource so the local copy aligns with
          // whatever the server already has. Skip client-only placeholder
          // subjects (`_new:`/`_local:`) — they never exist on the server, so
          // there's nothing to align with, and merging back a "not found"
          // response would reset `Resource.new`, re-arming the local-change
          // subscriber's dirty-tracking for the next edit and looping this
          // exact drop (see the `_new:` guard in `resource.ts`'s Loro
          // subscription). Commit subjects are skipped for the same reason in
          // reverse: the Commit on the server is already what it will always
          // be, so there is nothing to align, and the legacy `/commits/<sig>`
          // form carries unescaped signature characters that only produce a
          // failed fetch.
          if (
            !entry.subject.startsWith('_new:') &&
            !entry.subject.startsWith('_local:') &&
            !isCommitSubject(entry.subject)
          ) {
            this.fetchResourceFromServer(entry.subject).catch(() => undefined);
          }
        },
        // Any definite refusal parks after `BLOCK_AFTER_FAILURES`, named or
        // not; only failures to get an answer retry without end.
        isBlockingError: (entry, e) =>
          isBlockingDrainError(
            e,
            entry.lastAttemptError ?? '',
            entry.lastAttemptCode,
          ),
        onRepeatedFailure: (entry, e) => {
          // Reported and announced before; an edit only repeats the refusal.
          if (
            entry.serverLacks &&
            entry.blockedNotified &&
            isServerLacksFailure(e)
          ) {
            return;
          }

          const error = asError(e);
          const report = () =>
            this.eventManager.emit(StoreEvents.CommitRepeatedlyFailing, {
              subject: entry.subject,
              error,
              failures: entry.failures ?? 0,
              server: this.serverForSubject(entry.subject),
              drive: this.getDrive(),
              ageMs: Math.max(0, Date.now() - entry.enqueuedAt),
              outboxSize: this.outbox.size,
              connected: this._serverConnected,
              isGenesis: entry.signedGenesis !== undefined,
              rearmedAfterResync: entry.rearmedAfterResync === true,
            });
          const refused = this.refusedDriveOf(
            error.message,
            entry.lastAttemptCode,
            entry.subject,
          );

          // A refusal the app resolves (the drive moves to browser-only) is
          // not a failure worth reporting: nothing keeps failing afterwards.
          if (refused && this.refusedDriveHandler) {
            this.settleRefusedDrive(refused, error.message, report);

            return;
          }

          report();
        },
        onBlocked: (entry, e) => {
          if (
            isMissingParentRefusal(
              entry.lastAttemptError ?? '',
              entry.lastAttemptCode,
            )
          ) {
            setServerLacks(entry, true);
          } else if (!isServerLacksFailure(e)) {
            // Refused for another reason now, which is news.
            setServerLacks(entry, false);
          }

          const announced = this.notifyBlockedSync(
            entry.subject,
            entry.lastAttemptError ?? '',
            entry.blockedNotified === true,
            entry.lastAttemptCode,
            entry.enqueuedAt,
            entry.serverLacks,
          );

          // Remembered across reloads (persisted with the entry), so a write
          // that stays blocked is announced once, not on every page load.
          if (announced) entry.blockedNotified = true;
        },
        isConflictError: entry =>
          isCausalityConflictRefusal(
            entry.lastAttemptError ?? '',
            entry.lastAttemptCode,
          ),
        isPendingDepsError: entry =>
          isPendingDepsRefusal(
            entry.lastAttemptError ?? '',
            entry.lastAttemptCode,
          ),
        onConflict: entry =>
          isPendingDepsRefusal(
            entry.lastAttemptError ?? '',
            entry.lastAttemptCode,
          )
            ? this.recoverPendingDeps(entry)
            : this.rebaseConflictedEdit(
                entry.subject,
                entry.lastAttemptError ?? '',
              ),
      });

      // Children may call syncDirtyResources themselves. Start them only after
      // the parent's drain has completed, never from inside its drain callback.
      for (const parent of [...this.batchedResources.keys()]) {
        if (this.resources.get(parent)?.getLastCommitForChain()) {
          await this.saveBatchForParent(parent);
        }
      }
    } finally {
      this.emitSyncStatus();
      // Re-arm for entries that remain — including ones skipped this pass
      // because they're still inside their backoff window (those fire no
      // `onChange`, so without this re-arm they would strand). `scheduleOutbox-
      // Drain` computes the next wake from `nextDueAt()`.

      if (this.outbox.size > 0) {
        this.scheduleOutboxDrain();
      }
    }
  }

  /**
   * The server refused this subject's delta as a `CAUSALITY_CONFLICT`: its
   * writes lost LWW against stored state this doc never held (seen after a
   * Loro trap rebuilt the doc). The same delta can never succeed. Keep the
   * values the person has now for the properties the server named as
   * dropped, merge the server's state into the local doc, and set those
   * values again on top of it, so the next drain sends an edit that causally
   * follows the server's. The outbox calls this once per entry.
   */
  private async rebaseConflictedEdit(
    subject: string,
    message: string,
  ): Promise<'rebased' | 'settled' | 'skip' | 'park'> {
    if (isLoroPoisoned()) return 'skip';

    const dropped = droppedPropertiesOf(message);
    const before = this.resources.get(subject);

    // Without the list we cannot tell the person's writes from the server's
    // newer ones; re-applying every difference would undo other devices.
    if (!dropped?.length || !before) {
      this.fetchResourceFromServer(subject).catch(() => undefined);

      return 'park';
    }

    const mine = dropped.map(prop => [prop, before.get(prop)] as const);
    // Merges into the existing doc (`Resource.merge` imports the server
    // snapshot); never replaces it, as the entry is still pending.
    await this.fetchResourceFromServer(subject);

    if (isLoroPoisoned()) return 'skip';

    const resource = this.resources.get(subject);
    if (!resource || resource.error) return 'park';

    const same = (a: unknown, b: unknown) =>
      JSON.stringify(a) === JSON.stringify(b);
    let changed = false;

    for (const [prop, value] of mine) {
      if (same(resource.get(prop), value)) continue;
      await resource.set(prop, value as JSONValue, false);
      changed = true;
    }

    if (!changed) {
      this.outbox.clearDirty(subject);
      this.emitSyncStatus();

      return 'settled';
    }

    this.outbox.markDirty(subject);
    this.notify(resource);

    return 'rebased';
  }

  /**
   * The server refused this subject's update as `PENDING_DEPS` a second time,
   * although the retry carried the whole oplog (the drain rewinds the save
   * cursor after the first refusal). So the local doc cannot produce an
   * update the server can import: it holds ops whose history neither side
   * can supply. The known way to get there is a shallow doc (restored from a
   * "Discard history" backup, or synced from a peer that holds one) whose
   * cut includes ops the server never received: a shallow doc exports only
   * the ops after its cut, whatever version it is asked to export from.
   *
   * Recovery, once per entry (the outbox calls it): fetch the server's state,
   * find the properties written by ops this doc holds and the server does not
   * (by op id against the server's version vector), replace the local doc
   * with the server's and set those values again on top, so the next drain
   * sends a delta from the server's own version.
   *
   * Only those properties: there is no `dropped` list here, and re-applying
   * every value that differs from the server's would undo other devices'
   * newer writes. When the ops the server lacks cannot all be named (some lie
   * before the shallow cut, or touch a container outside the `properties`
   * map, such as a rich-text body) the edit is parked and the person told,
   * rather than sent partly and the rest of the local doc thrown away.
   *
   * A 404 means the server does not have the resource at all. The entry is
   * parked with that answer as its error, so the Sync page can offer to
   * connect the device that has it or discard the changes.
   */
  private async recoverPendingDeps(
    entry: OutboxEntry,
  ): Promise<'rebased' | 'settled' | 'skip' | 'park'> {
    if (isLoroPoisoned()) return 'skip';

    const { subject } = entry;

    const resource = this.resources.get(subject);
    if (!resource?.getLoroDoc() || resource.error) return 'park';

    let serverSnapshot: Uint8Array | undefined;

    try {
      serverSnapshot = await this.fetchServerLoroSnapshot(subject);
    } catch (e) {
      const error = asError(e);
      if (!isNotFound(error)) throw e;

      setServerLacks(entry, true);
      entry.lastAttemptError = error.message;
      entry.lastAttemptCode = undefined;

      return 'park';
    }

    setServerLacks(entry, false);

    if (isLoroPoisoned()) return 'skip';

    if (!serverSnapshot?.length || this.resources.get(subject) !== resource) {
      return 'park';
    }

    let serverVersion: VersionVector;

    try {
      serverVersion = LoroLoader.Loro.decodeImportBlobMeta(
        serverSnapshot,
        false,
      ).partialEndVersionVector;
    } catch {
      return 'park';
    }

    const unsent = resource.propertiesWrittenPast(serverVersion);
    if (!unsent) return 'park';

    const mine = unsent.map(prop => [prop, resource.get(prop)] as const);

    if (!resource.importLoroUpdate(serverSnapshot, true).complete) {
      return 'park';
    }

    // The doc now holds exactly the server's ops: export from there.
    resource.restoreSaveCursor(encodeB64(serverVersion.encode()));

    const same = (a: unknown, b: unknown) =>
      JSON.stringify(a) === JSON.stringify(b);
    let changed = false;

    for (const [prop, value] of mine) {
      if (same(resource.get(prop), value)) continue;

      if (value === undefined) resource.remove(prop);
      else await resource.set(prop, value as JSONValue, false);
      changed = true;
    }

    // The queued local snapshot (and its rewound cursor) is the doc that
    // could not be sent: replace both, or the next drain merges it back in.
    const db = this.clientDb;
    const durable =
      db?.supportsDurablePersistence === true && db.openState !== 'unavailable';
    this.outbox.clearBaseVersion(subject);

    if (!changed && !resource.hasOpsPastSaveCursor()) {
      this.outbox.clearDirty(subject);
      resource.markSynced();
      this.addResource(resource, { skipCommitCompare: true });
      this.emitSyncStatus();

      return 'settled';
    }

    if (durable) await resource.checkpointPendingSave(undefined, true);

    this.outbox.markDirty(subject);
    this.notify(resource);

    return 'rebased';
  }

  /** The server's Loro snapshot of `subject`, read without merging it into
   *  the store's copy. Undefined when the server sent no Loro state. */
  private async fetchServerLoroSnapshot(
    subject: string,
  ): Promise<Uint8Array | undefined> {
    const agent = this.getAgent();
    const { resource } = await this.client.fetchResourceHTTP(subject, {
      signInfo: agent ? { agent, serverURL: this.getServerUrl() } : undefined,
      serverURL: this.getServerUrl(),
    });
    if (resource.error) throw resource.error;

    return resource.receivedLoroSnapshot();
  }

  /**
   * Outbox sort order: agents → current drive → everything else,
   * with shallow-parent before deep (and a class before what is made of it)
   * within the last tier. Agents
   * must exist on the server before their commits validate (except an
   * agent whose parent is queued too: see `hasQueuedParent`); the
   * drive must exist before its children's `parent` references
   * resolve.
   */
  private sortOutboxEntries = (
    entries: readonly OutboxEntry[],
  ): OutboxEntry[] => {
    // A queued document (including a delete) belongs to its original
    // target. A different drive's connection must not accept it.
    const eligible = entries.filter(entry =>
      this.canCommitSubject(entry.subject),
    );

    const tiers = new Map(
      eligible.map(entry => [entry, this.outboxTier(entry.subject)]),
    );

    return eligible.sort((a, b) => {
      const [pa, da] = tiers.get(a)!;
      const [pb, db] = tiers.get(b)!;

      return pa - pb || da - db;
    });
  };

  /**
   * The ordering tier of an outbox subject: `[priority, depth]`. Entries in
   * one tier have no ordering dependency on each other, so the outbox drains
   * them concurrently (pipelined COMMITs) and barriers between tiers; see
   * `OutboxDrainContext.tierOf`. Subjects whose resource is not loaded
   * report depth 0, as the sort always did.
   */
  private outboxTier(subject: string): [number, number] {
    let priority = 2;
    if (isAgentSubject(subject) && !this.hasQueuedParent(subject)) priority = 0;
    else if (subject === this.drive) priority = 1;

    return [priority, this.outboxDepth(subject)];
  }

  /**
   * How many levels `subject` is below its drive. A class that is queued too
   * counts like a parent: the server refuses an instance ("Failed getting
   * class") until it has the class, which often is deeper in the tree, such as
   * the drive's app class for an app.
   */
  private outboxDepth(subject: string, above: string[] = []): number {
    const resource = this.resources.get(subject);
    const parent = resource?.get(core.properties.parent);

    if (
      typeof parent !== 'string' ||
      !parent ||
      parent === subject ||
      above.includes(subject) ||
      above.length >= 20
    )
      return 0;

    const isA = resource?.get(core.properties.isA);
    const queuedClasses = (Array.isArray(isA) ? isA : []).filter(
      c => typeof c === 'string' && c !== parent && this.outbox.hasPending(c),
    ) as string[];
    const path = [...above, subject];

    return (
      1 +
      Math.max(
        ...[parent, ...queuedClasses].map(s => this.outboxDepth(s, path)),
      )
    );
  }

  /**
   * Whether `subject`'s parent is itself still waiting in the outbox. An
   * agent created under a parent — an app's agent in the drive's App
   * identities folder — is admitted through that parent's append right; sent
   * ahead of it, the server finds no parent and answers that only the agent
   * itself may create its Agent resource. Such an agent drains in the depth
   * order below, after its parent, instead of first.
   */
  private hasQueuedParent(subject: string): boolean {
    const parent = this.resources.get(subject)?.get(core.properties.parent);

    return (
      typeof parent === 'string' &&
      parent !== subject &&
      this.outbox.hasPending(parent)
    );
  }

  /**
   * Whether signing `resource` as `agent` would put another agent's name on
   * an Agent resource, which the server refuses from any key but its own.
   * Compared by key, not spelling: the same key appears as `atomic:agent:`,
   * `did:ad:agent:`, base64url or padded base64. An access key's profile
   * (filed under its issuer's folder) counts too: its issuer signs it with the
   * key itself (`signOwnResourceAs`), and an edit left after that key is
   * released is held, never sent signed by the issuer.
   */
  private signsForeignAgentResource(resource: Resource, agent: Agent): boolean {
    return this.isOtherAgent(resource.subject, agent);
  }

  /** Whether `subject` is an Agent resource, and not that of `agent`. */
  public isOtherAgent(subject: string, agent?: Agent): boolean {
    return (
      isAgentSubject(subject) &&
      !!agent?.subject &&
      agentKeyOf(subject) !== agentKeyOf(agent.subject)
    );
  }

  /** Subjects of Agent resources with edits waiting for their own agent, by
   *  agent key. In memory: the resource itself still holds the ops. */
  private heldForOwner = new Map<string, Set<string>>();

  private holdForOwner(subject: string): void {
    const key = agentKeyOf(subject);
    const held = this.heldForOwner.get(key) ?? new Set<string>();
    held.add(subject);
    this.heldForOwner.set(key, held);
  }

  private releaseHeldFor(agent: Agent | undefined): void {
    const key = agent?.subject ? agentKeyOf(agent.subject) : undefined;
    const held = key ? this.heldForOwner.get(key) : undefined;

    if (!key || !held) return;

    this.heldForOwner.delete(key);

    for (const subject of held) this.outbox.markDirty(subject);
  }

  private outboxTierOf = (entry: OutboxEntry): string => {
    const [priority, depth] = this.outboxTier(entry.subject);

    return `${priority}:${depth}`;
  };

  /**
   * Drain one subject's outbox entry under sign-at-drain. Steps:
   *
   *  0. If a `signedDestroy` envelope is queued (`Resource.destroy()`
   *     while the POST could not be made or acked), POST it verbatim and
   *     drop the entry — there is no Loro delta to sign for a subject
   *     that is going away, so steps 1-2 are skipped. A creation that
   *     never started delivery and its subsequent deletion cancel out.
   *  1. If a `signedGenesis` envelope is queued (DID-derived subject
   *     whose POST hadn't acked yet), POST it. Server idempotently
   *     applies. On success: clear genesis, run the wasNew pipeline
   *     (subscribeWebSocket + saveBatchForParent), advance the Loro
   *     save cursor on the resource so subsequent delta exports start
   *     from this version.
   *  2. If the subject has accumulated local Loro ops (`markDirty` was
   *     called since the last successful drain), export the delta,
   *     sign ONE commit, POST. On
   *     success: clear dirty, `setLastCommitValue`, advance cursor.
   *
   *  Resource must be loaded in the store; cold drains for unloaded
   *  subjects fall through to a `getResource` (OPFS-first, then server)
   *  that rehydrates the Loro state before signing — but only once
   *  clientDb is ready. (On failure the entry stays dirty and the
   *  next drain trigger retries.)
   *
   *  Re-posting a server-applied commit is safe thanks to idempotent
   *  replay accept.
   */
  private drainOutboxSubject = async (subject: string): Promise<void> => {
    let entry = this.outbox.getEntry(subject);
    if (!entry || this.heldRoute(subject)) return;

    // A `_new:` subject has no derived DID yet — it must be sign-genesis'd
    // (which renames it to `did:ad:<sig>`) before it can be POSTed. The
    // current UI no longer creates these, but an outbox written by an older
    // build may still hold one. Reaching the drain with one means: the server
    // rejects `subject: "_new:…"` with a 500 ("Unable to parse string as
    // URL") and the failed POST reschedules the drain, storming the server
    // forever. Drop the stray dirty bit rather than retry an un-POSTable
    // commit. The genesis derivation happens in `_saveInner`/`newResource`.
    if (subject.startsWith('_new:')) {
      this.outbox.clearGenesis(subject);
      this.outbox.clearDirty(subject);
      this.emitSyncStatus();

      return;
    }

    const commitEndpoint = () =>
      new URL('/commit', this.serverForSubject(subject)).toString();
    const endpoint = commitEndpoint();

    // Step 0: a queued destroy supersedes everything else for this subject.
    // Handled BEFORE the cold-drain `getResource` below, which would refetch
    // the (server-side still existing) resource and resurrect it locally.
    if (entry.signedDestroy) {
      await this.drainDestroy(subject, entry.signedDestroy, endpoint, {
        neverSynced: !!entry.genesisUnsent && !isMadeAgain(entry),
      });

      return;
    }

    const db = this.clientDb;
    const agentAtStart = this.getAgent();
    const transportAtStart = this.commitTransport;
    const boundary = transportAtStart ? 'host-accepted' : 'server-accepted';
    // A database that failed for good (a worker that kept trapping) stays
    // closed until the page reloads. Waiting to checkpoint in it would keep
    // this save in memory only, and lose it on reload; the server is now the
    // only place it can be kept.
    const durable =
      db?.supportsDurablePersistence === true && db.openState !== 'unavailable';

    const assertCurrent = () => {
      if (
        db !== this.clientDb ||
        agentAtStart !== this.getAgent() ||
        transportAtStart !== this.commitTransport ||
        endpoint !== commitEndpoint() ||
        this.heldRoute(subject) ||
        entry !== this.outbox.getEntry(subject) ||
        entry?.signedDestroy
      ) {
        throw new RequestCancelledError('Save queue changed during delivery');
      }
    };

    entry.fileOwed = false;

    const deliverAttachment = async (file: Resource) => {
      assertCurrent();

      try {
        await this.maybePushBlobForResource(file, new URL(endpoint).origin);
      } catch (e) {
        if (entry) entry.fileOwed = true;
        throw e;
      }

      assertCurrent();
    };

    let offlineSnapshotLoaded = false;

    // Restore queued edits before exporting a delta or overwriting its row.
    // Merge into the live document to retain edits made during the DB read.
    if (db && (entry.baseVersion || (durable && entry.signedGenesis))) {
      if (!(durable ? await db.waitForInit() : db.isReady)) return;
      assertCurrent();
      const { jsonAd, snapshot } = await db.getResourceWithSnapshot(subject);
      assertCurrent();

      if (snapshot?.length) {
        if (!this.resources.has(subject) && jsonAd)
          this.hydrateResourceFromJson(subject, JSON.parse(jsonAd));
        const resource =
          this.resources.get(subject) ?? (await this.getResource(subject));
        assertCurrent();
        offlineSnapshotLoaded = resource.importLoroUpdate(
          snapshot,
          !resource.hasLoroDoc(),
        ).complete;
        if (!offlineSnapshotLoaded)
          throw new Error('Could not recover the queued local snapshot');
      } else if (durable && entry.baseVersion) {
        throw new Error('Queued local snapshot is unavailable');
      }
    }

    // Step 1: POST the pre-signed genesis if present. The genesis
    // commit's `loroUpdate` was captured in `signChanges` at sign
    // time; `_loroVersionAtLastSave` was advanced THERE to the same
    // version. So we do NOT advance the cursor again here — doing so
    // would silently drop any ops the user typed between
    // `setGenesisCommit` and this drain pass (they're past the
    // genesis's captured version but would be marked "saved" by an
    // overzealous `markLoroSaved()`). Step 2 below picks those up.
    const postedGenesis = !!entry.signedGenesis;

    if (entry.signedGenesis) {
      const genesis = entry.signedGenesis;
      // Record the attempt in the pre-send checkpoint. A reload can lose
      // the reply after the server created the resource, in which case a
      // subsequent offline delete still needs to reach the server.
      const wasUnsent = entry.genesisUnsent;
      entry.genesisUnsent = undefined;

      if (durable && genesis.loroUpdate) {
        let resource = this.resources.get(subject);

        // Older outboxes can have a signed genesis without a snapshot row.
        if (!resource || resource.loading) {
          resource ??= new Resource(subject);
          resource.setStore(this);
          if (!resource.importLoroUpdate(genesis.loroUpdate).complete)
            throw new Error('Could not restore the queued genesis');
          resource.loading = false;
          this.resources.set(subject, resource);
        }

        const genesisVersion = LoroLoader.Loro.decodeImportBlobMeta(
          genesis.loroUpdate,
          false,
        ).partialEndVersionVector;
        await resource.checkpointPendingSave(
          encodeB64(genesisVersion.encode()),
        );
      } else if (
        wasUnsent &&
        (db?.openState !== 'unavailable' || !this.outbox.isStoredIn(db))
      ) {
        // Persist the attempt even if the worker never opened and the
        // queue lives in localStorage. Skip a permanently failed writer.
        await this.outbox.flush();
      }

      assertCurrent();

      // Ours, from before the POST: the echo can land before the ack and
      // must be recognised either way (see `applyIncoming`).
      if (genesis.signature) {
        this.resources
          .get(subject)
          ?.appliedCommitSignatures.add(genesis.signature);
      }

      assertCurrent();
      const created = await this.postCommit(genesis, endpoint);
      assertCurrent();

      if (
        !transportAtStart &&
        this.hasServer &&
        entry.drive &&
        !this.isTransferring(entry) &&
        (entry.drive !== subject ||
          this.resources.get(subject)?.hasClasses(server.classes.drive))
      ) {
        this.setDriveServer(entry.drive, this.serverForSubject(subject));
      }

      setServerLacks(entry, false);
      // Publish the acknowledgement before ResourceSaved listeners decide
      // whether this new resource can be subscribed on the server.
      this.outbox.clearGenesis(subject);
      const commitId = commitIdOf(created);
      const resource = this.resources.get(subject);

      if (resource)
        this.saveAcceptances.set(resource.__internalObject, { boundary });

      if (resource && commitId) {
        resource.setLastCommitValue(commitId);
        resource.applyToStore('local-acked', { commitId });
        resource.markSynced();
        if (resource.get(BLOB)) await deliverAttachment(resource);
        // wasNew pipeline — first-time subscribe + save batched children
        this.subscribeWebSocket(subject);
        // The server may have held the real home all along.
        if (!transportAtStart && (await this.isHome(subject)))
          void this.fetchResourceFromServer(subject).catch(() => undefined);
        // The genesis POST IS a save — fire `ResourceSaved` so listeners
        // waiting on first persistence run. The FilePicker, for example,
        // can't upload a file until its parent resource exists on the
        // server, so it sets `https://placeholder` and schedules the real
        // upload on `ResourceSaved`. When a resource is created via genesis
        // alone (no follow-up Loro delta), step 2 below short-circuits and
        // never notifies — so without this the scheduled upload never runs
        // and the placeholder is left dangling.
        this.notifyResourceSaved(resource);
      }

      entry = this.outbox.getEntry(subject);

      if (!entry) {
        this.emitSyncStatus();

        return;
      }
    }

    // Step 2: sign and POST the accumulated Loro delta, if any.
    let resource = this.resources.get(subject);

    if (!resource) {
      // Cold drain: resource not in memory. Typical shape: the entry was
      // restored from storage after a page load, and nothing on the
      // current page renders this subject — so no view will EVER load it,
      // and waiting for "the hydration path" would strand the entry (and
      // `pendingDirtyCount`) forever. Load it ourselves and drain on top.
      //
      // Critical ordering: do NOT load before clientDb (OPFS) is ready.
      // The OPFS snapshot is where unsynced local edits live; loading
      // server state instead would export an empty delta and clear the
      // dirty bit, silently dropping them. Until it's ready, leave the
      // entry dirty — the next drain pass retries.
      if (this.clientDb && !this.clientDb.isReady) {
        this.emitSyncStatus();

        return;
      }

      // OPFS-first, then server. Throws on hard failure (offline DID,
      // network error) — the outbox failure/backoff machinery takes over.
      resource = await this.getResource(subject);
      assertCurrent();

      if (resource.error) {
        throw resource.error;
      }
    }

    // Cold-drain extension: even if there's a Resource object in
    // `this.resources` for the subject, treat it as "not hydrated"
    // when it's still loading and has no Loro doc state. A fresh
    // placeholder (`getResourceLoading` cold-call before clientDb
    // hydrate completes) shows up here as `loading=true` with an
    // empty Loro doc — draining it would `exportLoroDeltaForDrain →
    // undefined → clearDirty`, permanently dropping the
    // restored offline edit before its real state has
    // a chance to land.
    const hasLoroState =
      resource.hasLoroDoc() && !!resource.getLoroDoc()?.oplogVersion();

    if (resource.loading && !hasLoroState) {
      this.emitSyncStatus();

      return;
    }

    const agent = this.signerFor(resource.subject);
    if (!agent) return;

    // An Agent resource is created and written by that agent alone (the
    // server rejects any other signer). The signer is picked here, at drain
    // time, so an identity swap between the edit and this point would send
    // agent A's profile signed as agent B. Hold the edit for its owner
    // instead: it stays dirty on the resource, is not an error, and is
    // re-queued when that agent is current again (see `setAgent`).
    if (this.signsForeignAgentResource(resource, agent)) {
      this.holdForOwner(resource.subject);
      this.outbox.clearDirty(subject);
      this.emitSyncStatus();

      return;
    }

    if (entry.baseVersion) resource.restoreSaveCursor(entry.baseVersion);

    const lastCommit = resource.getLastCommitForChain();
    const isFirstCommit = !lastCommit;
    // Tag this commit's Loro change with a unique token so the oplog keeps
    // a distinct Change per Atomic commit — `getLoroHistory` buckets by it
    // to reconstruct one version per commit. The token only needs to be
    // unique within the doc's oplog (including across reloads, since a
    // rehydrated doc carries its old tokens), so combine wall-clock time
    // with a monotonic counter.
    const commitToken = `c-${this.randomPart()}`;
    // Capture {bytes, version} atomically so the cursor advances to
    // the version that's in this commit — not to a later one that
    // arrived during the await on `postCommit`.
    let exported = resource.exportLoroDeltaForDrain(isFirstCommit, commitToken);

    if (!exported) {
      // Only a restored snapshot equal to the offline baseline can prove
      // that there is no document delta left.
      if (
        entry.baseVersion &&
        !postedGenesis &&
        !(
          offlineSnapshotLoaded &&
          resource.hasLoroDoc() &&
          !resource.hasOpsPastSaveCursor()
        )
      ) {
        console.warn(
          `[Outbox] empty Loro export for ${subject} with offline baseVersion; leaving dirty for retry`,
        );
        this.emitSyncStatus();

        return;
      }

      // A server can accept the document while the attachment PUT fails.
      // Keep using the same queue row and endpoint until both are delivered.
      this.outbox.clearBaseVersion(subject);

      if (!postedGenesis && resource.get(BLOB)) {
        await deliverAttachment(resource);
        this.finishDocumentDelivery(resource);
      } else {
        this.outbox.clearDirty(subject);
        this.emitSyncStatus();
      }

      return;
    }

    const { bytes: delta, versionAfterExport } = exported;

    if (durable) {
      await resource.checkpointPendingSave();
      assertCurrent();
    }

    const builder = new CommitBuilder(subject);
    builder.setLoroUpdate(delta);
    const commit = await builder.sign(agent);
    assertCurrent();

    // Registered before the POST, not after the ack: the server echoes the
    // commit to this connection too, and under load that echo lands before
    // `COMMIT_OK`. `applyIncoming` recognises it by signature and imports it
    // without a notify, so an own save never re-renders the page mid-edit.
    if (commit.signature) {
      resource.appliedCommitSignatures.add(commit.signature);
    }

    let created: Commit;

    try {
      created = await this.postCommit(commit, endpoint);
      assertCurrent();
      setServerLacks(entry, false);
      this.saveAcceptances.set(resource.__internalObject, { boundary });
    } catch (e) {
      // Pending-deps rejection: the delta we just sent starts past ops the
      // server never received (an earlier commit was lost after the save
      // cursor advanced). Retrying the same delta can never succeed — the
      // missing base won't appear server-side. Drop the cursor so the next
      // drain attempt (scheduled by the outbox backoff) exports a
      // self-contained snapshot, which the server can always merge; that
      // re-delivers the lost range too.
      if (
        e instanceof Error &&
        isPendingDepsRefusal(
          e.message,
          e instanceof AtomicError ? e.code : undefined,
        )
      ) {
        assertCurrent();
        resource.clearLoroSaveCursor();
        if (durable) await resource.checkpointPendingSave(undefined, true);
        else this.outbox.clearBaseVersion(subject);
      }

      throw e;
    }

    const commitId = commitIdOf(created);

    if (commitId) {
      resource.setLastCommitValue(commitId);
      resource.applyToStore('local-acked', { commitId });
    }

    // Advance the cursor to the version that was IN this commit, not
    // to current oplog version — any local ops added during the
    // `await postCommit` round-trip are post-commit and must remain
    // dirty until the next drain pass.
    resource.markLoroSavedAt(versionAfterExport);

    // The offline baseline (if any) has now been exported and acked — the
    // cursor sits at or past it, so drop it. Any still-dirty ops past the
    // cursor are online edits with the live cursor as their baseline.
    this.outbox.clearBaseVersion(subject);

    if (resource.get(BLOB)) await deliverAttachment(resource);
    this.finishDocumentDelivery(resource);
  };

  private finishDocumentDelivery(resource: Resource): void {
    const subject = resource.subject;
    // Did this commit capture everything, or did the user type more
    // during the `await postCommit` round-trip? Compute BEFORE firing
    // `notifyResourceSaved` so the `_dirty` flag is already cleared
    // when a ResourceSaved listener re-reads `hasUnsavedChanges()` or
    // `getSaveState()`; otherwise it reads a stale `true`.
    const caughtUp = !resource.hasOpsPastSaveCursor();

    if (caughtUp) {
      resource.markSynced();
      this.outbox.clearDirty(subject);

      // Persist the now-synced state to the local ClientDb (OPFS). The
      // `applyToStore('local-acked')` above ran while this subject still had a
      // pending outbox entry, so `addResource`'s `!hasPendingCommits` gate
      // skipped the snapshot write. `clearDirty` just removed the entry, so
      // `hasPendingCommits` is false now — re-run the persist. Without this an
      // edit reaches the server but the local cache keeps the pre-edit
      // snapshot, and a reload reads the stale state (the WS commit echo is
      // deduped by commitId, so it won't re-persist it either).
      //
      // Queue the put BEFORE `ResourceSaved` so listeners that re-query
      // (table totals) post onto the same worker after this write, not
      // against the pre-edit index.
      this.addResource(resource, { skipCommitCompare: true });
    } else {
      this.outbox.markDirty(subject);
    }

    this.notifyResourceSaved(resource);

    this.emitSyncStatus();
  }

  /**
   * Drain a queued destroy (step 0 of {@link drainOutboxSubject}).
   *
   * `neverSynced`: the entry still carries an unposted `signedGenesis`, so
   * the resource was created AND deleted before either write reached the
   * server. A destroy of a subject the server has never seen would only be
   * refused, and a never-synced resource needs no tombstone — POST neither,
   * drop the entry, make sure the local copy is gone.
   *
   * A server answer that says the resource is already gone (see
   * {@link isSettledDestroyRefusal}) counts as an ack: the goal of the
   * delete is met. Every other failure is rethrown so the outbox applies
   * its usual backoff / terminal / blocking classification and
   * `Resource.destroy()` can surface it to the caller.
   */
  private async drainDestroy(
    subject: string,
    destroy: Commit,
    endpoint: string,
    opts: { neverSynced: boolean },
  ): Promise<void> {
    const original = this.outbox.getEntry(subject);

    if (!opts.neverSynced) {
      // Registered before the POST like every own commit: should the server
      // echo anything for this subject before the ack, it is ours.
      if (destroy.signature) {
        this.resources
          .get(subject)
          ?.appliedCommitSignatures.add(destroy.signature);
      }

      try {
        await this.postCommit(destroy, endpoint);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);

        if (
          !isSettledDestroyRefusal(
            msg,
            e instanceof AtomicError ? e.code : undefined,
          )
        ) {
          throw e;
        }

        console.debug(
          `[Outbox] destroy of ${subject} already settled on the server: ${msg}`,
        );
      }
    }

    if (
      original !== this.outbox.getEntry(subject) ||
      original?.signedDestroy !== destroy ||
      this.heldRoute(subject) ||
      endpoint !== new URL('/commit', this.serverForSubject(subject)).toString()
    )
      throw new RequestCancelledError('Save queue changed during deletion');

    // Drops the whole entry: nothing else about this subject is worth
    // syncing. Then make sure the resource is gone locally too — `destroy()`
    // already removed it optimistically, but a cold drain after a reload
    // (or a fetch that raced the delete) may have brought it back.
    // A slot that was made again stays; its genesis goes out next.
    const madeAgain = isMadeAgain(original);
    this.outbox.clearDestroy(subject);
    if (!madeAgain) this.removeResource(subject, true, destroy.createdAt);
    this.emitSyncStatus();
  }

  /**
   * Compute the drive sync state: a hash summarizing all resources' Loro
   * version vectors, plus the individual VV data for diff computation.
   * Used by the sync protocol to determine what needs syncing.
   */
  public async computeDriveSyncState(
    drive: string,
    { sparse = false }: { sparse?: boolean } = {},
  ): Promise<DriveSyncState> {
    // Collect VVs from WASM DB (persisted snapshots)
    let allVVs: Record<string, Record<string, number>> = {};

    // The state is what the server compares against: built from memory alone
    // (the database not attached yet, or not answering) it claims the client
    // holds a handful of resources, and the server answers by sending the
    // whole drive again. Wait for the database, and fail the sync attempt
    // rather than describe a partial state.
    if (!this.clientDb && !(await this.waitForClientDb())) {
      if (this.clientDbExpected) {
        throw new Error('Local database not attached yet');
      }
    }

    if (this.clientDb) {
      try {
        if (!this.clientDb.isReady) {
          if (!(await this.clientDb.waitForReady())) {
            throw new Error('Local database is not ready');
          }

          // The page's first reads waited for the same moment. The worker
          // answers in order, and behind this scan they miss the short
          // deadline a read has during a sync.
          await new Promise(resolve => setTimeout(resolve, 0));

          if (!this.clientDb) throw new Error('Local database was detached');
        }

        // Scoped to THIS drive via the same parent-index walk the server uses
        // (`collect_drive_subjects`): O(this drive) instead of O(every resource
        // in every drive). It also keeps foreign-drive subjects out of the VV
        // we send — the server treats a client-known subject it doesn't have in
        // the drive as a pull/remove candidate, so an unscoped VV made every
        // single-drive sync reason about unrelated drives' resources.
        const endVV = perfSpan('clientdb.getVersionVectorsForDrive');
        allVVs = await readDriveVersionVectors(this.clientDb, drive);
        endVV({ count: Object.keys(allVVs).length });
      } catch (e) {
        throw new Error(`Local database unavailable for sync: ${e}`);
      }
    }

    // Also collect from in-memory resources that belong to this drive.
    // Covers freshly created resources not yet persisted to the WASM DB.
    for (const [subject, resource] of this.resources) {
      if (allVVs[subject]) continue;

      // Only include resources belonging to this drive
      const parent = resource.get(core.properties.parent) as string | undefined;

      if (subject !== drive && parent !== drive) continue;

      // A draft nobody has saved (the new-resource form's) is not ours to
      // announce: the server would ask for it and the drive would gain a
      // resource the user never created. It joins the drive on `save()`.
      if (resource.new) continue;

      const doc = resource.getLoroDoc?.();

      if (!doc) continue;

      // Debug: inspect the VV
      try {
        const vv = doc.oplogVersion?.();

        // VersionVector from loro-crdt has toJSON() → Map<PeerID, number>
        if (vv && typeof vv.toJSON === 'function') {
          const vvMap: Record<string, number> = {};
          const jsonMap = vv.toJSON() as Map<string, number>;

          for (const [peerId, counter] of jsonMap) {
            vvMap[String(peerId)] = Number(counter);
          }

          if (Object.keys(vvMap).length > 0) {
            allVVs[subject] = vvMap;
          }
        }
      } catch {
        // Loro doc may not be fully initialized
      }

      // If VV is empty but resource exists and isn't new, include it with
      // an empty VV so the server knows we have it (even if we can't diff).
      // This happens when Loro state was clobbered by a merge from server
      // JSON-AD that doesn't include the snapshot. A lookup that failed or
      // still runs is not a resource we have: claiming the drive itself made
      // a peer link wait for rights that only its first copy brings.
      if (!allVVs[subject] && resource.isReady()) {
        allVVs[subject] = {};
      }
    }

    // F1 interim (planning/unified-sync.md): the outbox drain is the only
    // writer for dirty subjects — signs a commit, rights-checked on the
    // hub. VV sync must cover only subjects the outbox doesn't know about.
    // A subject with a pending outbox entry (mid-backoff, or just not
    // drained yet this pass) would otherwise show up "ahead" in the VV we
    // send here, and the server answers by requesting a `SYNC_PUSH` of the
    // raw (unsigned) Loro bytes for it — bypassing rights checks entirely
    // for that edit. Dropping it here means the server sees no VV for the
    // subject and won't ask; the drain picks it up once its backoff clears.
    for (const subject of Object.keys(allVVs)) {
      if (this.isDrainOwned(subject)) {
        delete allVVs[subject];
      }
    }

    if (sparse) {
      // Per-resource counters as they are: no peer table, no matrix. Each
      // resource has a peer of its own, so the dense form below is resources
      // times peers, and the hash and frame built from it dominated opening a
      // large drive.
      const vvs: Record<string, Record<string, number>> = {};

      for (const [subject, vv] of Object.entries(allVVs)) {
        vvs[subject] = Object.fromEntries(
          Object.entries(vv).filter(([, counter]) => counter !== 0),
        );
      }

      return {
        drive,
        driveHash: await canonicalDriveHashV2(vvs),
        peers: [],
        resources: {},
        vvs,
        hashVersion: 2,
      };
    }

    // Collect unique peer IDs across all resources
    const peerSet = new Set<string>();

    for (const vv of Object.values(allVVs)) {
      for (const peerId of Object.keys(vv)) {
        peerSet.add(peerId);
      }
    }

    const peers = [...peerSet].sort();
    const peerIndex = new Map(peers.map((p, i) => [p, i]));

    // Build compact resource VV list (counters indexed by peers array)
    const resources: Record<string, number[]> = {};

    for (const [subject, vv] of Object.entries(allVVs)) {
      const counters = new Array(peers.length).fill(0);

      for (const [peerId, counter] of Object.entries(vv)) {
        const idx = peerIndex.get(peerId);

        if (idx !== undefined) {
          counters[idx] = counter;
        }
      }

      resources[subject] = counters;
    }

    // Canonical hash, byte-identical to the Rust server (see
    // `canonicalDriveHash` / planning/drive-reconciliation.md Phase 1).
    const driveHash = await canonicalDriveHash(resources);

    return { drive, driveHash, peers, resources };
  }

  /**
   * Query the local WASM database. Returns null if no ClientDb is available.
   * This runs in a Web Worker and does not block the main thread.
   */
  public async queryLocalDb(
    opts: ClientDbQueryOpts,
  ): Promise<ClientDbQueryResult | null> {
    const clientDb = this.clientDb;

    if (!clientDb) return null;

    // Wait for the DB to be ready
    if (!clientDb.isReady) {
      const ready = await clientDb.waitForReady();

      // Another identity's database, or none, was attached in the meantime.
      if (this.clientDb !== clientDb) return this.queryLocalDb(opts);

      if (!ready) return null;
    }

    try {
      return await clientDb.query(opts);
    } catch (e) {
      console.warn('[ClientDb] query failed:', e);

      return null;
    }
  }

  /**
   * Try to load a resource from the WASM DB (OPFS).
   * Returns the Resource if found, or null if not available.
   */
  private async fetchResourceFromClientDb(
    subject: string,
    opts: { replace?: boolean } = {},
  ): Promise<Resource | null> {
    if (!this.clientDb) return null;

    if (!this.clientDb.isReady) {
      const ready = await this.clientDb.waitForReady();

      if (!ready) return null;
    }

    try {
      const { jsonAd, snapshot } =
        await this.clientDb.getResourceWithSnapshot(subject);
      if (!jsonAd) return null;

      return (
        this.hydrateOfflineReplay(
          subject,
          JSON.parse(jsonAd),
          snapshot ?? null,
          opts.replace,
        ) ?? null
      );
    } catch {
      return null;
    }
  }

  /** Build a Resource from a parsed JSON-AD object, hydrate Loro,
   *  and route through the unified ingress with `offline-replay`
   *  source. Used by both the OPFS-cold-load path and the
   *  per-page-reload outbox restore path.
   *
   *  Returns the store's own copy, or `undefined` when the ingress refused
   *  the state (the subject was destroyed in this session). Never the
   *  Resource built here when it was refused: that one has no store, so a
   *  caller that edits and saves it fails with "Resource has no store".
   *
   *  `replace` is an explicit re-read (a forced refresh): the JSON is newer
   *  than the cached copy, so it is applied even when no snapshot came with
   *  it. Without it, a ready resource with no snapshot is left alone. */
  private hydrateOfflineReplay(
    subject: string,
    parsed: Record<string, unknown>,
    snapshot?: Uint8Array | null,
    replace = false,
  ): Resource | undefined {
    const existing = this.getResolved(subject);
    const normalized = this.normalizeSubject(subject);
    const withoutHistory = this._withoutLoroHistory.has(normalized);

    // A stored answer to a query is never newer than the one already here.
    // Answers have independent Loro histories, so a merge settles on a random
    // peer: a read that outlived its deadline could put the previous visit's
    // page back over what the server just sent.
    if (existing?.isReady() && !replace && isComputedResult(normalized)) {
      return existing;
    }

    if (!snapshot?.length && existing?.isReady() && !replace) {
      if (snapshot === null && withoutHistory) {
        this._withoutLoroHistory.set(normalized, 'stored');
      }

      // A query's projection contains no causal history. Importing it as a new
      // peer makes subsequent edits depend on operations the server never saw.
      if (
        this.clientDb?.isInitialized &&
        existing.get(commits.properties.lastCommit) !==
          parsed[commits.properties.lastCommit]
      ) {
        void this.reads.local(normalized).catch(() => undefined);
      }

      return existing;
    }

    const resource = new Resource(subject);
    resource.applyHydratedValues(
      Object.entries(parsed).filter(([key]) => key !== '@id') as [
        string,
        JSONValue,
      ][],
    );

    // JSON is a read cache, not a replacement for the document's causal
    // history. Reconstructing it as fresh ops makes later edits lose LWW
    // against the existing server document (notably agent profile renames).
    if (snapshot?.length) {
      resource.importLoroUpdate(snapshot, true);
      this._withoutLoroHistory.delete(this.normalizeSubject(subject));
    } else {
      resource.getLoroDoc();

      // Only when nothing with real history is here to merge into: a
      // placeholder, or nothing at all.
      if (!existing || existing.loading) {
        this._withoutLoroHistory.set(
          normalized,
          snapshot === undefined ? 'projection' : 'stored',
        );
      }
    }

    resource.loading = false;
    const outcome = this.applyIncoming({
      subject: resource.subject,
      resource,
      source: 'offline-replay',
      replaceLoroDocsFromRemote:
        !!snapshot?.length && withoutHistory && !existing?.hasUnsavedChanges(),
    });

    // A query can return the row with its history inside. Nothing is written
    // back for it above, but later updates build on a real document: they are
    // stored, and an older read of the database cannot take its place.
    if (parsed[commits.properties.loroUpdate] !== undefined)
      this._withoutLoroHistory.delete(normalized);

    return outcome === 'applied' ? this.getResolved(subject) : undefined;
  }

  /**
   * True once a server has answered with this resource's whole state in this
   * session: an HTTP read without an error, or a WebSocket GET snapshot that
   * imported completely. False for a copy that only came from the local
   * database, from peers, or from partial live pushes, which may be stale or
   * incomplete. Lets a caller trust an ABSENT property without asking the
   * server again. False again once the cached copy carries an error.
   */
  public wasReadFromServer(subject: string): boolean {
    const resolved = this.resolveSubject(subject);

    return (
      this._readFromServer.has(resolved) && !this.resources.get(resolved)?.error
    );
  }

  /**
   * Normalizes a subject: if it is a relative path, it becomes a full URL using the server's base URL.
   * DIDs and full HTTP URLs are returned as-is.
   */
  /** Normalize then alias-resolve a user-supplied subject to its
   *  canonical key (the one used in the resources Map). */
  private resolveSubject(subject: string): string {
    const normalized = this.normalizeSubject(subject);

    return this.aliases.get(normalized) ?? normalized;
  }

  /**
   * True when `subject` is a placeholder (`_new:…`) that has since been aliased
   * to a real subject — i.e. the draft it stood for has been persisted.
   *
   * @deprecated The app no longer creates `_new:` placeholders. Create drafts
   * with `store.newResource({ deferGenesis: true })`: they keep their subject
   * when saved, so there is nothing to alias. Kept for backward compatibility.
   */
  public isAliased(subject: string): boolean {
    return this.aliases.has(this.normalizeSubject(subject));
  }

  /** Resolve a (possibly aliased) subject to its cached Resource. */
  private getResolved(subject: string): Resource | undefined {
    return this.resources.get(this.resolveSubject(subject));
  }

  /**
   * One HTTP GET for a subject whose socket is down. `answered`: the server
   * replied (with the resource or a real error such as 404/401, which stays on
   * the resource). `unreachable`: the request failed in transport. `skipped`:
   * it was cancelled or threw, so nothing is known about the server.
   */
  private async fetchOverHttpOnce(
    subject: string,
    opts: FetchOpts,
  ): Promise<'answered' | 'unreachable' | 'skipped'> {
    try {
      await this.fetchResourceFromServer(subject, {
        ...opts,
        noWebSocket: true,
      });
    } catch (e) {
      return isTransportError(e) ? 'unreachable' : 'skipped';
    }

    const got = this.getResolved(subject);

    if (!got || got.loading) return 'skipped';
    if (!got.error) return 'answered';

    return isTransportError(got.error) ? 'unreachable' : 'answered';
  }

  /**
   * The server's answer to a GET that already timed out. It replaces the
   * timeout's transport error, which said the server could not be reached,
   * and nothing else: a resource that loaded or got a newer error since
   * keeps it.
   */
  public applyLateReadError(subject: string, error: Error): void {
    const resource = this.getResolved(subject);
    if (!resource || resource.loading || !isTransportError(resource.error))
      return;

    this.failResource(subject, error);
  }

  /** Mark a resource as errored + not-loading + notify. No-op if
   *  the subject isn't in the store. */
  private failResource(subject: string, error: Error): void {
    const resource = this.getResolved(subject);
    if (!resource) return;
    resource.loading = false;
    resource.setError(error);
    this.notify(resource);
  }

  /**
   * Returns true if this store owns the given subject — i.e. local
   * Loro edits to it should be POSTed to our server. Used by the
   * sign-at-drain dirty filter: external-domain HTTP subjects and
   * derived commit-detail resources accept Loro hydration locally
   * but must not reach our `/commit` endpoint.
   */
  public isOwnedSubject(subject: string): boolean {
    if (isCommitSubject(subject)) return false;
    if (isAtomicIdentifier(subject)) return true;
    // `_new:` is the client-only transient subject between
    // `getResourceLoading` and the DID derive in `signChanges`.
    // `_local:` is Rust-side and shouldn't appear here.
    if (subject.startsWith('_new:')) return true;

    if (subject.startsWith('http://') || subject.startsWith('https://')) {
      try {
        const url = new URL(subject);

        // Query/endpoint URLs (`/query?page_size=…`, search, etc.) carry
        // query params. They're transient server-computed projections
        // that happen to be Loro-backed locally for client-side sorting
        // — NOT committable resources. A real resource subject never has
        // query params (commits strip them via `removeQueryParamsFromURL`).
        // Without this guard the Loro subscriber marks these dirty, they
        // enter the outbox, and the drain can never POST a commit for a
        // `/query?…` endpoint → `pendingDirtyCount` never reaches 0 and
        // every `waitForSynced` / offline-sync flow strands. (sync:219.)
        if (url.search) return false;

        return url.origin === new URL(this.serverUrl).origin;
      } catch {
        return false;
      }
    }

    return false;
  }

  public normalizeSubject(subject: string): string {
    const stripLeadingSlash = (value: string) =>
      value.startsWith('/') ? value.slice(1) : value;
    const maybeTempSubject = stripLeadingSlash(subject);

    // Internal temporary subjects (used during newResource before DID
    // derivation) are returned verbatim — they must not be resolved as URLs.
    if (isTemporarySubject(maybeTempSubject)) return maybeTempSubject;

    // Atomic identifiers — new URL() would mangle base64 characters.
    // Canonicalize `did:ad:` → `atomic:` so both spellings share one Map key.
    if (isAtomicIdentifier(subject)) {
      return canonicalizeScheme(subject);
    }

    // HTTP URLs are normalized
    if (subject.startsWith('http://') || subject.startsWith('https://')) {
      try {
        const url = new URL(subject);

        // Remove trailing slash if it's not the root
        if (url.pathname.length > 1 && url.href.endsWith('/')) {
          return url.href.slice(0, -1);
        }

        return url.href;
      } catch (e) {
        return subject;
      }
    }

    // Relative path - resolve to full URL
    // This also handles trailing slashes consistently
    try {
      const url = new URL(subject, this.serverUrl);

      if (url.pathname.length > 1 && url.href.endsWith('/')) {
        return url.href.slice(0, -1);
      }

      return url.href;
    } catch (e) {
      return subject;
    }
  }

  /**
   * Repair a document that has fallen behind: fetch full state and replace the
   * local doc with it.
   *
   * The live channel is deltas, and it has no way to say "you are missing
   * something". A receiver that misses one update queues every later one as
   * pending, which looks exactly like a document that quietly stopped syncing.
   * `SYNC_VV` already handles this at connect time; this is the mid-session
   * equivalent, triggered by the one signal available — an import that could
   * not fully apply.
   *
   * Failures are swallowed on purpose. This runs off the back of an incoming
   * update, the caller keeps its existing (stale but usable) state either way,
   * and a network error here should not surface as an error on a document the
   * user can still read.
   */
  private recoverFromIncompleteImport(
    subject: string,
    source: string | undefined,
    update: Uint8Array,
  ): void {
    const updates = this._gapUpdates.get(subject) ?? [];
    updates.push(update);
    this._gapUpdates.set(subject, updates);

    if (this._gapRecoveries.has(subject)) return;

    this.getResolved(subject)?.setRecovering(true);
    console.info(
      `[Store] incomplete Loro import for ${subject.slice(0, 60)} ` +
        `(source: ${source ?? 'unknown'}) — missing base state, catching up ` +
        `from the local database, else from the server.`,
    );

    // Destroyed while the repair ran (a cascade from its parent's delete,
    // say): "not found" is then the right answer, not a failure, and the
    // resource must not come back as an errored copy. The local-base replay
    // (#1905) waits on the local database first, which widened this window
    // enough for the delete e2e to hit it.
    const gone = () =>
      this.isDestroyed(subject) || this.hasPendingDestroy(subject);
    const fromServer = () =>
      gone()
        ? undefined
        : this.fetchResourceFromServer(subject, { forceOverride: true });
    const askServer = async () => !(await fromServer())?.error;
    const repair = this.clientDb
      ? this.replayOnLocalBase(subject).then(done => done || askServer())
      : askServer();

    const settled = repair
      .catch(error => {
        if (error instanceof RetiredSocketError) return false;

        if (gone()) {
          console.info(
            `[Store] ${subject.slice(0, 60)} was deleted while its missing state was being recovered.`,
          );

          return true;
        }

        console.warn(
          `[Store] failed to recover missing state for ${subject}:`,
          error,
        );

        if (!this.resources.get(subject)?.get(core.properties.isA)) {
          this.failResource(subject, asError(error));
        }

        return false;
      })
      .finally(() => {
        this._gapRecoveries.delete(subject);
        this._gapUpdates.delete(subject);
        const resource = this.getResolved(subject);

        if (resource) {
          resource.setRecovering(false);
          this.notify(resource);
        }
      });
    this._gapRecoveries.set(subject, settled);
  }

  /**
   * Put the history an update was built on under `subject`'s doc, from the
   * local database, then replay the updates that could not apply. True when
   * they all applied.
   *
   * The server sends a drive sync as deltas from the version vectors this
   * client reported, and those come from the local database. So the base a
   * sync delta needs is, by construction, the snapshot stored locally, one
   * worker round trip away. The doc in memory lacks it only because it was
   * built from something else: a local query's JSON-AD, or nothing at all
   * when the update is the first this page hears of the subject.
   *
   * Asking the server instead worked too, but only as fast as the server
   * answered, and meanwhile the resource sat under repair: `getResource`
   * waited on it and whatever was listed from it (the apps a table offers,
   * #1846) went stale.
   */
  private async replayOnLocalBase(subject: string): Promise<boolean> {
    const clientDb = this.clientDb;

    if (!clientDb) return false;
    if (!clientDb.isReady && !(await clientDb.waitForReady())) return false;

    let snapshot: Uint8Array | null;

    try {
      ({ snapshot } = await clientDb.getResourceWithSnapshot(subject));
    } catch {
      return false;
    }

    const resource = this.getResolved(subject);

    if (!snapshot?.length || !resource) return false;

    if (this.isDestroyed(subject) || this.hasPendingDestroy(subject)) {
      return false;
    }

    // A doc with no history of its own gains nothing from a merge but new
    // ops that can outvote the real ones, so it is replaced, unless it
    // carries an edit that has not reached the server.
    const replace =
      (this._withoutLoroHistory.has(subject) ||
        !this.hasRenderableContent(resource)) &&
      !resource.hasUnsavedChanges() &&
      !this.outbox.mayHavePending(subject);

    if (!resource.importLoroUpdate(snapshot, replace, true).complete)
      return false;

    this._withoutLoroHistory.delete(subject);

    for (const update of this._gapUpdates.get(subject) ?? []) {
      if (!resource.importLoroUpdate(update).complete) return false;
    }

    resource.error = undefined;
    resource.loading = false;
    this.addResource(resource, { skipCommitCompare: true });

    return true;
  }

  /**
   * Bring the copies this store holds in memory up to date with the local
   * database, after something wrote to the database directly: a Cloud Vault
   * pull imports other devices' ops there, behind this store's back.
   *
   * Merged, never replaced: the copy in memory can hold an edit the database
   * has not seen yet. Left alone, that copy would also be written back whole
   * by its next save and put the older document over the imported one.
   * Subjects that are not in memory are skipped; their next read takes the
   * database's copy. `removed` are subjects the import deleted.
   *
   * `replaced` (a subset of `subjects`) are subjects whose stored document
   * took the place of the one that was stored: a resource re-created after
   * the deletion of the one this store may still hold. That copy is the
   * deleted resource, so it is dropped and the stored document read in its
   * place (`Resource.replaceWithStoredDocument`), an unsaved edit included:
   * a merge would bring the deleted content back, and so would the next save.
   *
   * In the native apps the local database is the embedded node: see
   * {@link mergeFromEmbeddedNode}.
   */
  public async mergeFromLocalDatabase(
    subjects: string[],
    removed: string[] = [],
    replaced: string[] = [],
  ): Promise<void> {
    const clientDb = this.clientDb;

    // An import filled it, so it can answer.
    this.clientDbIsNew = false;

    if (!clientDb) {
      if (this.requireOnlineWrites)
        await this.mergeFromEmbeddedNode(subjects, removed, replaced);

      return;
    }

    if (!clientDb.isReady && !(await clientDb.waitForReady())) return;

    for (const raw of removed) {
      if (this.resources.has(this.resolveSubject(raw)))
        this.removeResource(raw);
    }

    const takeStored = this.admitReplaced(replaced);

    for (const raw of subjects) {
      const subject = this.resolveSubject(raw);
      const resource = this.resources.get(subject);

      if (resource && takeStored.has(subject)) {
        const { jsonAd, snapshot } =
          await clientDb.getResourceWithSnapshot(subject);

        if (!snapshot?.length) {
          // Nothing to read it from: empty the copy and load it again.
          resource.clearUnsafe();
          await this.reloadResource(subject);
          continue;
        }

        const lastCommit = jsonAd
          ? JSON.parse(jsonAd)[commits.properties.lastCommit]
          : undefined;

        if (
          !resource.replaceWithStoredDocument(
            snapshot,
            typeof lastCommit === 'string' ? lastCommit : undefined,
          ).complete
        ) {
          throw new Error(
            `Could not read the stored state of ${subject} into the open copy`,
          );
        }

        resource.error = undefined;
        resource.loading = false;
        this._withoutLoroHistory.delete(subject);
        this.addResource(resource, { skipCommitCompare: true });
        continue;
      }

      if (
        !resource ||
        this.isDestroyed(subject) ||
        this.hasPendingDestroy(subject)
      ) {
        continue;
      }

      // A cached failure (the drive was not here before): look again.
      if (resource.error) {
        await this.reloadResource(subject);
        continue;
      }

      const { snapshot } = await clientDb.getResourceWithSnapshot(subject);

      if (!snapshot?.length) continue;

      // As in `replayOnLocalBase`: a doc with no history of its own is
      // replaced, unless it carries an edit that was not saved yet.
      const replace =
        (this._withoutLoroHistory.has(subject) ||
          !this.hasRenderableContent(resource)) &&
        !resource.hasUnsavedChanges() &&
        !this.outbox.mayHavePending(subject);

      if (!resource.importLoroUpdate(snapshot, replace, true).complete) {
        throw new Error(
          `Could not merge the stored state of ${subject} into the open copy`,
        );
      }

      this._withoutLoroHistory.delete(subject);
      this.addResource(resource, { skipCommitCompare: true });
    }
  }

  /**
   * The app's node refused a change and keeps nothing of it: show again what
   * the node has. A resource that was never saved goes back to being a draft,
   * so saving it again is refused again instead of finding nothing to do.
   */
  private async undoRefusedWrite({
    subject,
    signedGenesis,
    signedDestroy,
  }: OutboxEntry): Promise<void> {
    if (signedGenesis) {
      this.resources.get(subject)?.stashGenesis(signedGenesis);

      return;
    }

    await this.mergeFromLocalDatabase([subject], [], [subject]);

    if (signedDestroy) await this.getResource(subject);
  }

  /**
   * Re-created after this store destroyed it, and the import admitted the
   * re-creation: the destroy no longer describes what is stored. An unsent
   * destroy (`hasPendingDestroy`) still wins.
   *
   * A queued write of the copy that is dropped goes with it: its delta was
   * made on the deleted document, and draining it would export against that
   * document's base.
   */
  private admitReplaced(replaced: string[]): Set<string> {
    const subjects = new Set(replaced.map(raw => this.resolveSubject(raw)));

    for (const subject of subjects) {
      if (this.hasPendingDestroy(subject)) continue;

      this.clearDestroyed(subject);
      this.outbox.discard(subject);
    }

    return subjects;
  }

  /**
   * {@link mergeFromLocalDatabase} with the embedded node as the database.
   * The node also pushes what an import changed over the websocket. That does
   * not cover all of it: a deletion is not announced when the push falls
   * behind, state is refused for a subject this store destroyed, and state
   * under the commit id the open copy already has is taken for an echo and
   * does not re-render.
   */
  private async mergeFromEmbeddedNode(
    subjects: string[],
    removed: string[],
    replaced: string[],
  ): Promise<void> {
    for (const raw of removed) this.removeResource(raw);

    const refused = new Set(
      replaced
        .map(raw => this.resolveSubject(raw))
        .filter(subject => this.isDestroyed(subject)),
    );
    const takeStored = this.admitReplaced(replaced);
    // The person can have switched to a drive on another server meanwhile.
    const elsewhere = !isLoopbackHost(new URL(this.getServerUrl()).hostname);

    for (const raw of subjects) {
      const subject = this.resolveSubject(raw);
      const resource = this.resources.get(subject);

      if (elsewhere) {
        // That server cannot answer for the node; the next read asks it.
        if (takeStored.has(subject) || !resource?.hasUnsavedChanges())
          this.evictResource(subject);
        continue;
      }

      if (
        (!resource && !refused.has(subject)) ||
        this.isDestroyed(subject) ||
        this.hasPendingDestroy(subject)
      ) {
        continue;
      }

      const replacing = resource && takeStored.has(subject);

      if (replacing) {
        resource.dropDocument();
        resource.loading = true;
      }

      try {
        // Merged into the open copy, so an unsaved edit stays.
        await this.fetchResourceFromServer(subject);
        if (resource) this.notify(resource);
      } catch (error) {
        // One that cannot be read must not keep the others from updating.
        if (replacing) this.failResource(subject, asError(error));
        console.warn(`Could not refresh ${subject} from the node`, error);
      }
    }
  }

  /** Wait for the same write that applyIncoming started, including a reused
   * in-flight write. A later successful flush cannot recover a failed put.
   * An update that arrives before the state it builds on is repaired from the
   * local database or the server; only a repair that fails fails the sync. */
  public async applyDriveUpdate(
    subject: string,
    loroBytes: Uint8Array,
  ): Promise<void> {
    const outcome = this.applyIncoming({
      subject,
      loroBytes,
      source: 'ws-sync-push',
    });
    if (
      outcome === 'invalid' &&
      !(await withDeadline(
        Promise.resolve(
          this._gapRecoveries.get(this.normalizeSubject(subject)),
        ),
        REPAIR_DEADLINE_MS,
        false,
      ))
    )
      throw new Error(`Incomplete sync update for ${subject}`);
    const write = this.lastPersisted.get(this.resolveSubject(subject));
    if (write?.db === this.clientDb) await write?.done;
  }

  /**
   * Single ingress for resource state from any source: subject
   * normalisation, commit-id dedup, Loro hydration, atomic OPFS
   * persist, one `notify` — in that order.
   */
  public applyIncoming(
    change: IncomingChange,
  ): 'applied' | 'deduped' | 'invalid' {
    if (
      change.loroBytes &&
      !this.hasPendingDestroy(change.subject) &&
      this.isSlotMadeAgain(change.subject, change.loroBytes)
    )
      this.clearDestroyed(change.subject);

    // A destroyed resource must not come back. Before the drain POSTs the
    // envelope the server still holds it, and after the ack an answer that
    // was computed before the destroy landed can still be in flight, so a SUB
    // push, a reconnect SYNC or a fetch that raced the delete can all deliver
    // its state at either moment. Treat that state as already superseded.
    if (
      this.isDestroyed(change.subject) ||
      this.hasPendingDestroy(change.subject)
    )
      return 'deduped';

    // Every path below merges through Loro, and a trapped Loro instance only
    // traps again. The state is the server's (or another device's) and comes
    // back when the page is reloaded, which the app asks the person to do.
    if (isLoroPoisoned()) return 'deduped';

    // Resource-direct path: caller is the authoritative producer.
    if (change.resource) {
      if (
        change.source === 'local-acked' &&
        change.commitId &&
        change.resource.error instanceof AtomicError &&
        change.resource.error.type === ErrorType.NotFound
      ) {
        // A pre-genesis lookup may fail while the creation is in flight.
        // The server acknowledgement proves that this resource now exists.
        change.resource.error = undefined;
        change.resource.loading = false;
      }

      const alias =
        change.subject !== change.resource.subject ? change.subject : undefined;

      // The server's copy brings the real history with it.
      if (change.source === 'http-fetch') {
        this._withoutLoroHistory.delete(this.normalizeSubject(change.subject));
      }

      this.addResource(change.resource, {
        skipCommitCompare: true,
        alias,
        fromLocalDatabase: change.source === 'offline-replay',
        replaceLoroDocsFromRemote:
          change.replaceLoroDocsFromRemote ||
          (change.source === 'http-fetch' &&
            !change.resource.error &&
            isComputedResult(change.resource.subject)),
      });

      if (change.source === 'http-fetch') {
        const resolved = this.resolveSubject(change.subject);

        if (change.resource.error) this._readFromServer.delete(resolved);
        else this._readFromServer.add(resolved);
      }

      return 'applied';
    }

    if (!change.loroBytes) return 'invalid';

    const subject = this.normalizeSubject(change.subject);
    const existing = this.resources.get(this.aliases.get(subject) ?? subject);
    // A query's definition can have the same commit on successive GETs.
    // The answers have independent Loro histories and can contain different rows.
    const freshResult =
      change.source === 'ws-pending-get' &&
      !!change.replaceLoroDocsFromRemote &&
      isComputedResult(subject);

    // Echo dedup ⇒ no notify. Two ways to recognise our own commit: the
    // cached `lastCommit` matches (the ack already landed), or the id's
    // signature is one this client signed (`appliedCommitSignatures`, added
    // before the POST — the echo can arrive before the ack). The bytes are
    // still imported: the echo carries the `lastCommit` stamp the server
    // wrote under its own peer, and the next edit by anyone who loaded the
    // stored snapshot depends on that op. Without it that edit parks as
    // pending and the document stops being live for its author. Importing
    // our own ops again is a no-op for Loro.
    //
    // Not notifying matters as much as importing: a notify re-renders the
    // page, and an own save's echo lands right as the user opens the next
    // cell's picker (tables e2e "create and fill" on a loaded runner).
    const ownSignature = isCommitSubject(change.commitId ?? '')
      ? change.commitId!.replace(/^(atomic:commit:|did:ad:commit:)/, '')
      : undefined;
    const isOwnCommit =
      !!existing &&
      !!change.commitId &&
      (existing.get(commits.properties.lastCommit) === change.commitId ||
        (!!ownSignature && existing.appliedCommitSignatures.has(ownSignature)));

    if (
      !change.forceNotify &&
      !freshResult &&
      existing &&
      !existing.loading &&
      !existing.error &&
      isOwnCommit
    ) {
      if (!isCommitSubject(subject)) {
        existing.importLoroUpdate(change.loroBytes);
      }

      return 'deduped';
    }

    // Receiving state must not initiate another read of that same state.
    // getResourceLoading starts an OPFS/server lookup whose delayed fallback
    // can refetch a snapshot we have already applied. Only pending offline
    // edits need that local hydration to merge their durable copy back in.
    const resource =
      existing ??
      (this.outbox.mayHavePending(subject)
        ? this.getResourceLoading(subject, { newResource: false })
        : new Resource(subject));
    resource.setStore(this);
    // A GET response carrying the SNAPSHOT flag is authoritative full state
    // (`replaceLoroDocsFromRemote`). REPLACE rather than merge it — merging a
    // full snapshot into a doc the client already seeded with partial state (a
    // SUB push that delivered only some props) can surface only the seed's
    // props, leaving the resource class-less (the "deeply broken drive"). Don't
    // replace a commit-detail delta, and don't clobber unsaved local edits.
    //
    // `hasUnsavedChanges()` is in-memory only, so it's blind on a cold
    // reload: a WS reconnect can deliver the server's stale (pre-offline-
    // edit) snapshot for a subject whose offline edit only exists in
    // clientDb + the outbox's durable dirty bit —
    // nothing has called `set()` on THIS freshly-created Resource object
    // yet. Without also checking `outbox.hasPending`, `replace: true`
    // wipes the doc via `resetLoroState()` before the OPFS-based local
    // hydration (`fetchResourceWithLocalFallback`) gets a chance to merge
    // the offline edit back in — silently dropping it. See
    // `hydrateResourceFromJson`'s sibling comment for why that path
    // deliberately does NOT gate the OPPOSITE decision (whether to
    // hydrate at all) on this same durable bit — this is a different,
    // narrower gate: only whether a destructive replace is safe.
    const replace =
      !!change.replaceLoroDocsFromRemote &&
      !isCommitSubject(subject) &&
      !resource.hasUnsavedChanges() &&
      !this.outbox.mayHavePending(subject) &&
      // A doc with real history of its own is merged into, never swapped for
      // the sender's document. A node answers for an agent it made itself (a
      // bare stub under its own peer) with a full snapshot; replacing the
      // local profile with it threw away the name and its history, and the
      // two documents could no longer be merged afterwards. Replacing is for
      // a placeholder or a doc rebuilt without history (see
      // `replayOnLocalBase`, which makes the same call).
      (freshResult ||
        this._withoutLoroHistory.has(subject) ||
        !this.hasRenderableContent(resource));
    const { complete } = resource.importLoroUpdate(change.loroBytes, replace);

    // Full state: the doc holds the real history now, merged or replaced.
    if (change.replaceLoroDocsFromRemote && complete) {
      this._withoutLoroHistory.delete(subject);

      if (change.source === 'ws-pending-get') {
        this._readFromServer.add(this.resolveSubject(subject));
        // The marker of a partial copy, which this read completes. A merge of
        // an HTTP answer drops it the same way (`Resource.merge`).
        resource.removeUnsafe(core.properties.incomplete);
      }
    }

    // Commit-detail resources (`did:ad:commit:<sig>`) carry a single
    // commit's `loroUpdate`, which is a DELTA by design — importing it
    // into a fresh doc legitimately leaves "pending" ops (the base it
    // builds on lives in the committed-to resource, not here). They are
    // exempt from the incomplete-import guard below; otherwise every
    // commit fetched on refresh (e.g. <CommitDetail> in a chatroom)
    // would be failed and vanish.
    const isCommitDetail = isCommitSubject(subject);

    // Incomplete import: the bytes couldn't fully apply (missing base
    // ops left pending). The resource has whatever it had before plus
    // `lastCommit` — but NOT the real Loro-backed props. Without this
    // guard it would flip to `loading=false` and render as an empty
    // "loaded" resource (only `subject` + `lastCommit` showing), with
    // no error anywhere. Surface it instead. Skip the failure if the
    // resource already had usable content from a prior good import
    // (a late/partial live push shouldn't blow away a good state).
    if (!complete && !isCommitDetail) {
      // The resource already has usable content, so failing it would throw
      // away good state for the sake of an update we couldn't apply. The old
      // code took the other extreme and fell through to `return 'applied'`,
      // which is how a collaborator's text went missing in silence: one
      // delta arrives whose base ops we never saw, Loro parks it as pending,
      // and every later delta parks behind it. No error, no indicator — the
      // document simply stops being live until someone reloads.
      //
      // Ask for full state instead. `forceOverride` replaces rather than
      // merges, which is what closes the gap; `applyIncoming`'s own guards
      // still refuse to clobber unsaved local edits or a pending outbox.
      //
      // Deliberately NOT stamping `lastCommit` here. We did not apply that
      // commit, and claiming it would make the echo-dedup at the top of this
      // method drop the very fetch being issued to repair the gap.
      resource.loading = !this.hasRenderableContent(resource);
      this.addResource(resource, { skipCommitCompare: true });
      this.recoverFromIncompleteImport(
        subject,
        change.source,
        change.loroBytes,
      );

      return 'invalid';
    }

    if (change.commitId) resource.setLastCommitValue(change.commitId);
    // A successful read/update supersedes an earlier failed lookup (including
    // a pre-genesis read that arrived after this resource was created).
    resource.error = undefined;
    resource.loading = false;
    this.addResource(resource, { skipCommitCompare: true });

    return 'applied';
  }

  /**
   * Persist + notify a Resource into the store. Most callers
   * should prefer {@link applyIncoming}, which adds an explicit
   * `source` tag and a commit-id dedup. This direct entry is kept
   * for tests/benches and for paths that already own a Resource
   * but don't care about source attribution.
   */
  public addResource(
    resource: Resource,
    {
      skipCommitCompare,
      alias,
      replaceLoroDocsFromRemote,
      fromLocalDatabase,
    }: AddResourcesOpts = {},
  ): void {
    // The resource might be new and not have a store yet. We set it here.
    resource.setStore(this);

    const subject = this.normalizeSubject(resource.subject);

    if (alias) {
      const normalizedAlias = this.normalizeSubject(alias);

      if (normalizedAlias !== subject) {
        this.aliases.set(normalizedAlias, subject);
      }
    }

    if (resource.subject !== subject) {
      resource.setSubject(subject);
    }

    // Incomplete resources may miss some properties
    if (resource.get(core.properties.incomplete)) {
      // If there is a resource with the same subject, we won't overwrite it with an incomplete one
      const existing = this.resources.get(subject);

      if (existing && !existing.loading) {
        return;
      }
    }

    const storeResource = this.resources.get(subject);

    // Check if the resource has the same last commit as the one already in the store, if so, we don't want to notify so we don't trigger rerenders.
    if (!skipCommitCompare) {
      if (
        storeResource &&
        !storeResource.hasClasses(collections.classes.collection) &&
        !storeResource.loading &&
        !storeResource.new &&
        storeResource.get(commits.properties.lastCommit) ===
          resource.get(commits.properties.lastCommit)
      ) {
        return;
      }
    }

    // If the resource is already in the store, we merge it so code that
    // depends on the resource will get the new values.
    // EXCEPT: if the existing resource has unsaved local changes (dirty),
    // don't overwrite it with the server's version. The local changes
    // need to be synced first.
    if (storeResource === resource.__internalObject) {
      // A push or acknowledgement already updated this exact document.
      // Preserve the edit boundary without exporting and reimporting it.
      storeResource.sealPendingEdits();
    } else if (storeResource) {
      storeResource.merge(resource.__internalObject, {
        replaceLoroDocs: replaceLoroDocsFromRemote,
        fromLocalDatabase,
      });
    } else {
      this.resources.set(subject, resource.__internalObject);
    }

    const emitResource = storeResource ?? resource.__internalObject;

    // Persist the canonical merged resource, not the incoming snapshot. An
    // older response may contribute valid CRDT history without replacing a
    // newer local edit; writing the incoming object would roll back OPFS while
    // mounted readers continue to show the merged (correct) state.
    // Atomic put queued BEFORE notify. The worker's serialised
    // queue means a follow-up `queryLocalDb` (e.g. from
    // Collection.refresh in a notify listener) sees the new
    // resource. Skip for new/loading/incomplete/unsynced — those are
    // persisted by the save path once they are real, or are
    // placeholders.
    if (this.clientDb) {
      this.writeToClientDb(emitResource);
    } else if (this.clientDbExpected && isPersistableState(emitResource)) {
      // No local database attached YET. `initClientDb` detaches synchronously
      // when the identity changes and re-attaches only once that agent's own
      // database has been opened, which spans seconds on a cold load — so a
      // sign-in has a window where every resource the server delivers is held
      // in memory and written nowhere.
      //
      // Nothing re-adds a resource that was applied once, so that used to be
      // permanent: a drive sync landing in the window left the resources in
      // memory and out of the local index, `finishDriveSync` vouched for the
      // drive anyway, and `Collection.finishLocalDbPage` then treated the empty
      // index as authoritative and never asked the server. A second device
      // could open a drive and show none of its contents for the whole
      // session. Remember them and write them when the database arrives.
      this.pendingClientDbWrites.add(emitResource.subject);
    }

    this.notify(emitResource);

    // The real home may just have been merged into the one made here.
    if (
      !emitResource.new &&
      this.isOwnDrive(emitResource) &&
      emitResource.listHiddenHomeEntries()
    )
      emitResource.save().catch(e => {
        console.warn('Could not list the drives made on this device:', e);
      });
  }

  private async isHome(subject: string): Promise<boolean> {
    const home = await this.agent?.privateDriveSubject().catch(() => undefined);

    return !!home && this.normalizeSubject(home) === subject;
  }

  /**
   * Put back what an earlier version hid on the lists of the private drive,
   * see {@link findLostHomeEntries}. Leaves out `removed`, which the person
   * took off their list, and what cannot be read, such as a deleted drive.
   *
   * Returns whether it is done: then this device need not do it again. Until
   * the real home is here, or while a hidden drive is not found, it is not.
   */
  public async repairHome(removed: string[]): Promise<boolean> {
    const { agent } = this;
    const subject = await this.privateDriveSubject();
    const held = this.resources.get(this.normalizeSubject(subject));
    if (!held?.isReady() || held.new) return false;
    // None while Loro still loads, or when the home came without its history.
    const heldDoc = held.getLoroDoc();
    if (!heldDoc || !hasUnseededLists(held.subject, heldDoc)) return false;

    // The copy here can be older than the damage.
    if (!this.noServer && !this.isUnhostedDrive(subject)) {
      if (!this._serverConnected) return false;
      await this.fetchResourceFromServer(subject);
    }

    const home = this.resources.get(held.subject);
    const doc = home?.getLoroDoc();
    if (!home?.isReady() || !doc) return false;

    const skip = new Set(removed.map(canonicalizeScheme));
    const lost: Record<string, string[]> = {};
    let done = true;

    for (const [prop, entry] of findLostHomeEntries(home.subject, doc)) {
      if (skip.has(entry)) continue;
      const target = await this.getResource(entry);
      if (target.isReady() && !this.isDestroyed(entry))
        (lost[prop] ??= []).push(entry);
      // Not found can also mean that it still has to come from a backup.
      else if (!this.isDestroyed(entry) && !isUnauthorized(target.error))
        done = false;
    }

    // Someone else signed in meanwhile: they would sign this.
    if (this.agent !== agent) return false;

    if (Object.keys(lost).length > 0) {
      home.putBackHomeEntries(lost);
      await home.save();
    }

    return done;
  }

  private isOwnDrive(resource: Resource): boolean {
    const me = this.agent?.subject;
    if (!me || !resource.hasClasses(server.classes.drive)) return false;
    const creator = resource.getCreatedBy();

    return !!creator && agentKeyOf(creator) === agentKeyOf(me);
  }

  /** Subjects whose state arrived while no local database was attached, to be
   *  written once one is. Bounded by the attach window, which is one cold load
   *  or one identity change. */
  private pendingClientDbWrites = new Set<string>();

  /** Write what arrived while the local database was detached. A different
   *  worker is a different database file, so what {@link lastPersisted}
   *  says was already written does not apply to it. */
  private flushPendingClientDbWrites(): void {
    if (this.pendingClientDbWrites.size === 0) return;

    const subjects = [...this.pendingClientDbWrites];
    this.pendingClientDbWrites.clear();

    for (const subject of subjects) {
      this.lastPersisted.delete(subject);
      const resource = this._resources.get(
        this.aliases.get(subject) ?? subject,
      );

      if (resource) this.writeToClientDb(resource);
    }
  }

  /** Write what {@link writeToClientDb} held back, for every subject the
   *  outbox has now ruled out or finished with. */
  private flushDeferredClientDbWrites(): void {
    // Undefined while the outbox is still being constructed.
    if (
      !this.deferredClientDbWrites ||
      this.deferredClientDbWrites.size === 0
    ) {
      return;
    }

    for (const subject of [...this.deferredClientDbWrites]) {
      if (this.outbox.mayHavePending(subject)) continue;

      this.deferredClientDbWrites.delete(subject);
      const resource = this._resources.get(
        this.aliases.get(subject) ?? subject,
      );

      if (resource) this.writeToClientDb(resource);
    }
  }

  /** Persist a resource's current state to the local database, if there is one
   *  and this state is worth writing. */
  private writeToClientDb(resource: Resource): void {
    // An unsynced offline edit lives ONLY in the local database until the
    // outbox drain reads it back. A copy that arrived from the server, with
    // none of that edit in it, would replace it: on a reload the database takes
    // seconds to open, the server's copy lands first, is queued as a write
    // behind the open, and the drain then reads the server's state back as if
    // it were the edit's. Nothing past the synced baseline, so the entry was
    // cleared and the edit lost. While the outbox cannot yet say (its rows come
    // from that same database) or holds an entry, a doc with no edit of its
    // own waits; the write is made once the entry is gone.
    if (
      this.outbox.mayHavePending(resource.subject) &&
      !resource.hasUnsavedChanges()
    ) {
      this.deferredClientDbWrites.add(resource.subject);

      return;
    }

    this.deferredClientDbWrites.delete(resource.subject);

    if (
      // Skip persisting when the worker has a known init failure (e.g.
      // OPFS leader-election couldn't steal the lock — Firefox doesn't
      // support `navigator.locks.request({ steal: true })`). Without this
      // gate every single `addResource` would queue a `putResourceWithSnapshot`
      // that fails with the same error, flooding the console with one
      // stack trace per resource. The worker itself has already warned
      // once when init failed — that single line is the actionable signal.
      !this.clientDb ||
      this.clientDb.initError ||
      !isPersistableState(resource) ||
      // Not sent and not queued: in a native shell that is an edit whose save
      // was refused. Stored, it would show after a page load as if it was
      // saved, while nothing sends it.
      (this.requireOnlineWrites && resource.hasUnsavedChanges()) ||
      // Rebuilt from the local database's own JSON-AD: writing it back would
      // replace the history stored there with ops that have none (#1905).
      // An edit on it is still written, by the save.
      (this._withoutLoroHistory.has(this.normalizeSubject(resource.subject)) &&
        !resource.hasUnsavedChanges())
    ) {
      return;
    }

    // Captured, because the write is reported asynchronously and the worker
    // can be swapped out from under it by an identity change.
    const clientDb = this.clientDb;

    try {
      const row = resource.toClientDbRow();

      if (!row) return;

      // Skipped when this exact state is already written there: a table
      // built from a template used to do 64 writes for 15 resources.
      this.persistState(clientDb, resource.subject, row).catch(e => {
        // A follower's in-flight write is deliberately cancelled on leader
        // handoff; the next attempt retries it. That is not a storage fault
        // to report as an error.
        if (!(e instanceof RequestCancelledError)) {
          console.error(
            `[ClientDb] put failed for ${resource.subject.slice(0, 60)}:`,
            e,
          );
        }
      });
    } catch (e) {
      console.error(
        `[ClientDb] put serialization threw for ${resource.subject.slice(0, 60)}:`,
        e,
      );
    }
  }

  /**
   * Create a new resource.
   *
   * When `did` is `true` (the default) the genesis commit is signed locally so
   * the resource's real DID (`did:ad:<signature>`) is known immediately — no
   * server round-trip required.  An agent must be set on the store for DID
   * resources.
   *
   * The resource is **not** pushed to the server yet; call `resource.save()`
   * to persist it.
   */
  public async newResource<C extends OptionalClass = UnknownClass>({
    subject,
    parent,
    isA,
    propVals,
    propDatatypes,
    isCopy = false,
    noParent,
    did,
    genesisCert,
    createdAt,
    homeSeed,
    deferGenesis,
    contentAddressedProperty,
    contentAddressedLens,
  }: CreateResourceOptions = {}): Promise<Resource<C>> {
    const agentSubject = this.getAgent()?.subject;
    const shouldUseDid =
      did ?? !!(agentSubject && isAgentSubject(agentSubject));
    // A resource without a parent defaults to the server's root. A top-level
    // resource (a Drive) needs neither, so a Store with no server can make one.
    const parentSubject = parent || this.serverUrl;

    if (!parentSubject && !noParent) {
      throw new Error(
        'newResource needs a `parent` (or `noParent: true`) when the Store has no serverUrl.',
      );
    }

    const normalizedParent = parentSubject
      ? this.normalizeSubject(parentSubject)
      : '';

    const normalizedIsA = Array.isArray(isA) ? isA : [isA];

    const GENESIS_PROP = 'https://atomicdata.dev/properties/genesis';

    // The immutable `drive` this resource lives in. Undefined for a top-level
    // (noParent) resource, and for one whose parent cannot be loaded: its cert
    // then names no drive, and `signChanges` stamps the active one.
    const resolvedDrive = noParent
      ? undefined
      : await this.driveForChildOf(normalizedParent);

    if (this.getAgent()?.subject !== agentSubject) {
      throw new RequestCancelledError(
        'The account changed while a resource was being created.',
      );
    }

    // Mint the DID up front from a self-verifying genesis certificate (mirrors
    // `lib/src/commit.rs::create_did`): the cert's fields — signer, createdAt,
    // nonce, parent, drive — are all known at creation, so the resource carries
    // its real `did:ad:<cert-signature>` from birth. No `_new:` placeholder, no
    // post-sign rename. A caller-supplied subject (incl. `did:ad:agent:`, whose
    // identity is its public key, not a cert) is used verbatim.
    let newSubject: string;
    let genesisCertB64: string | undefined;

    if (contentAddressedProperty) {
      const shortname = propVals?.[core.properties.shortname];
      const datatype = propVals?.[core.properties.datatype];

      if (
        noParent ||
        !parent ||
        typeof shortname !== 'string' ||
        typeof datatype !== 'string'
      ) {
        throw new Error(
          'contentAddressedProperty needs parent, shortname and datatype',
        );
      }

      newSubject = propertyId(normalizedParent, shortname, datatype);

      // Two devices can mint the same Property. Reuse it instead of failing.
      const existing = this.resources.get(newSubject);

      if (existing && !existing.new) {
        return existing as Resource<C>;
      }
    } else if (contentAddressedLens) {
      const from = propVals?.[core.properties.lensFrom];
      const to = propVals?.[core.properties.lensTo];

      if (
        noParent ||
        !parent ||
        typeof from !== 'string' ||
        typeof to !== 'string'
      ) {
        throw new Error(
          'contentAddressedLens needs parent, lensFrom, lensTo and lensTransform',
        );
      }

      newSubject = lensId(from, to, propVals?.[core.properties.lensTransform]);

      // Two devices can mint the same Lens. Reuse it instead of failing.
      const existing = this.resources.get(newSubject);

      if (existing && !existing.new) {
        return existing as Resource<C>;
      }
    } else if (genesisCert) {
      const minted = await this.mintFromCert(genesisCert);
      newSubject = subject ?? minted.did;
      genesisCertB64 = minted.certB64;
    } else if (subject) {
      newSubject = subject;
    } else if (shouldUseDid) {
      const minted = await this.mintCertDid(
        noParent ? '' : normalizedParent,
        resolvedDrive ?? '',
        createdAt,
      );
      newSubject = minted.did;
      genesisCertB64 = minted.certB64;
    } else {
      newSubject = this.createHTTPSubject(normalizedParent);
    }

    // Creating a resource under a subject this store destroyed earlier is the
    // one thing that legitimately undoes a tombstone. Minted DIDs never
    // collide, so in practice this is a caller-supplied subject: an unhosted
    // drive rebuilt in place, or a test fixture.
    this.clearDestroyed(newSubject);

    const resource = this.getResourceLoading(newSubject, { newResource: true });

    if (homeSeed) {
      await enableLoro();
      resource.seedHome(homeSeed);
    }

    // Carry the inline cert (mirrors `commit.rs:299`): the server verifies the
    // DID against it and materializes createdBy/createdAt/parent/drive from it.
    if (genesisCertB64) {
      await resource.set(GENESIS_PROP, genesisCertB64, false);
    }

    if (normalizedIsA[0]) {
      await resource.addClasses(...(normalizedIsA as string[]));
    }

    if (!noParent) {
      await resource.set(core.properties.parent, normalizedParent);
      // The same value that seeded the cert's immutable `drive` above; the
      // server's rights check consults this stable grant instead of walking a
      // parent that may not be materialized yet (the parent-before-child 401
      // cascade). `validate:false` skips the ontology fetch.
      if (resolvedDrive) await resource.set(DRIVE_PROP, resolvedDrive, false);
    }

    if (propVals) {
      for (const [key, value] of Object.entries(propVals)) {
        const datatype = propDatatypes?.[key];
        await resource.set(
          key,
          value,
          datatype === undefined,
          datatype,
          !isCopy,
        );
      }
    }

    // Sign the genesis commit locally now — its subject is already the cert DID,
    // so `signChanges` derives nothing and renames nothing — then STASH it ON
    // THE RESOURCE (not the outbox). Creating a resource must not persist it;
    // only `save()` does (it moves the stash into the outbox). So a
    // created-but-never-saved resource (e.g. an unfilled `TableNewRow`) is never
    // POSTed. This is the only remaining `signChanges` call site.
    if (
      !deferGenesis &&
      ((shouldUseDid && !subject) ||
        genesisCert ||
        contentAddressedProperty ||
        contentAddressedLens)
    ) {
      const genesisCommit = await resource.signChanges(this.getAgent()!);
      resource.stashGenesis(genesisCommit);
    }

    return resource;
  }

  /**
   * Creates a new Drive for the current Agent, saves it, links it into the
   * agent's drive list, and gives it a default Ontology. Returns the Drive's
   * Resource (already saved).
   *
   * This is the canonical way to create a drive — EVERY drive-creation flow
   * (onboarding, dev-drive, the New Drive dialog) must go through it, so
   * drive invariants (permissions, switcher list, default ontology) live in
   * exactly one place.
   */
  public async createDrive(
    name: string,
    opts: CreateDriveOpts = {},
  ): Promise<Resource> {
    const { description, subdomain, agentName, personal = true } = opts;
    const agent = this.getAgent();

    if (!agent?.subject) {
      throw new Error('Cannot create a drive without an Agent');
    }

    // Older secrets spell the same person differently, and every device has to
    // seed the same home.
    const me = personal
      ? agentSubjectOf(await agent.getPublicKey())
      : agent.subject;
    const propVals: HomeSeed = {
      [core.properties.name]: name,
      [core.properties.write]: [me],
      [core.properties.read]: [me],
    };

    const resolvedDescription =
      description ?? (personal ? 'Your personal drive.' : undefined);

    if (resolvedDescription !== undefined) {
      propVals[core.properties.description] = resolvedDescription;
    }

    if (subdomain) {
      propVals[SUBDOMAIN_PROP] = subdomain;
    }

    if (personal) {
      // Only what this device holds. Asking a server here could take as long as
      // it likes, and is not needed: what is made below gives way to a home
      // that exists elsewhere.
      const existing = await this.getLocalResource(
        await this.resolvePrivateDriveSubject(agent),
      ).catch(() => undefined);

      if (
        existing &&
        !existing.new &&
        existing.hasClasses(server.classes.drive)
      ) {
        const oldPointer = await this.linkPrivateDrive(
          existing,
          agent.subject,
          agentName,
        );
        await this.maybeMigrateOldPrivateDrive(existing, [
          oldPointer,
          agent.initialDrive,
        ]);

        return existing;
      }
    }

    // An additional drive is only useful if the user can find it again, and
    // the only place it gets listed is the personal drive. So having one is a
    // precondition, checked before anything is written rather than after.
    //
    // Doing it afterwards produced the worst of both: the drive was created,
    // the listing failed, and the dialog said "Drive created" — leaving a real
    // resource the user had just been told about and could not find. Failing
    // here means nothing is made and the reason is the one thing they see.
    const privateDriveResource = personal
      ? undefined
      : await this.ensurePrivateDrive();

    const genesisCert = personal
      ? privateDriveCert(decodeB64(await agent.getPublicKey()))
      : undefined;

    // Pin the personal drive to the derived subject. `newResource` would
    // otherwise mint one by signing the certificate through the agent's
    // provider — the same non-deterministic signature this method just looked
    // the drive up by, so the drive would be created under a subject no
    // subsequent lookup could ever find.
    const personalSubject = personal
      ? await this.resolvePrivateDriveSubject(agent)
      : undefined;

    // Another device may hold this home, or a server we cannot reach. Only
    // with a key that was made just now nobody can.
    const isNewHome = personal && takeNewKey(await agent.getPublicKey());

    const drive = await this.newResource({
      isA: server.classes.drive,
      noParent: true,
      propVals: personal && !isNewHome ? undefined : propVals,
      homeSeed: personal
        ? {
            [core.properties.isA]: [server.classes.drive],
            ...(isNewHome ? undefined : propVals),
          }
        : undefined,
      genesisCert,
      subject: personalSubject,
    });

    const key = this.normalizeSubject(drive.subject);
    if (opts.unhosted) this.registerUnhostedDrive(drive.subject);
    else if (opts.server) this.creatingOn.set(key, new URL(opts.server).origin);

    try {
      try {
        await this.saveNewDrive(drive);
      } catch (e) {
        if (!(personal && (await this.keepRefusedPrivateDrive(drive, e))))
          throw e;
      }

      if (personal) {
        const oldPointer = await this.linkPrivateDrive(
          drive,
          agent.subject,
          agentName,
        );
        await this.maybeMigrateOldPrivateDrive(drive, [
          oldPointer,
          agent.initialDrive,
        ]);
      } else {
        await this.addToSavedDrives(drive, privateDriveResource!);
      }

      // Every drive gets a default Ontology: the home for classes and
      // properties created inside the drive (e.g. table Row classes), so they
      // don't pile up directly under the drive itself. Skip if a previous
      // device already created one — two random ontology DIDs would fork.
      await this.ensureDefaultOntology(drive);
    } finally {
      this.creatingOn.delete(key);
    }

    return drive;
  }

  /**
   * Everyone has a private drive, also on a server that will not host it: a
   * server in owner mode refuses it as a new drive. Its first save is then
   * refused, and every later write to it would be too, such as the drives it
   * lists or what was shared with this person after accepting an invite. It
   * then goes on as a drive no server hosts, kept on this device; Cloud Vault
   * and paired devices still sync it.
   *
   * Only for an owner-mode refusal. A managed node's "not enrolled" can mean
   * the drive has a pending or suspended enrollment, or lives on another node
   * (a private drive's subject comes from the key, so on a new browser it may
   * already exist elsewhere). The app's refused-drive handler checks the
   * account for that case, so it is left to the handler.
   */
  private async keepRefusedPrivateDrive(
    drive: Resource,
    error: unknown,
  ): Promise<boolean> {
    // Queued when the app resolves such refusals, thrown when it does not.
    if (!(error instanceof SaveQueuedError) && !isNotEnrolledError(error))
      return false;
    if (!this.isDriveRefusedByOwnerModeServer(drive.subject, error))
      return false;
    if (this.requireOnlineWrites) return false;

    this.outbox.discard(drive.subject);
    this.registerUnhostedDrive(drive.subject);
    await drive.save();

    return true;
  }

  /** Drives {@link createDrive} is making right now, with the server chosen
   *  for each. Their commits go there without switching the Store's server. */
  private readonly creatingOn = new Map<string, string>();

  /** The first save of a new drive. With a chosen server, only that server's
   *  acceptance counts; a drive it did not take is dropped again. */
  private async saveNewDrive(drive: Resource): Promise<void> {
    const key = this.normalizeSubject(drive.subject);
    const chosen = this.creatingOn.get(key);

    if (!chosen) {
      await drive.save();

      return;
    }

    this.setDriveServer(key, chosen);

    try {
      const { boundary } = await drive.saveWithReceipt();

      if (boundary !== 'server-accepted')
        throw new AtomicError(
          `${new URL(chosen).host} could not be reached, so the drive was not created.`,
          ErrorType.Transport,
        );
    } catch (e) {
      // Nothing stays queued, so say why the server refused it.
      const refusal = this.outbox.getEntry(drive.subject)?.lastAttemptFailure;
      this.outbox.discard(drive.subject);
      this.forgetDriveServer(key);
      this.removeResource(drive.subject);
      throw e instanceof SaveQueuedError && refusal ? refusal.cause : e;
    }
  }

  /**
   * Makes `drive` the agent's personal/home drive: seeds the saved-drives
   * switcher list with itself and links it on the Agent resource (optionally
   * naming the agent in the same commit).
   */
  /**
   * Seeds the switcher list on `drive` and, when a complete Agent resource is
   * available, writes `privateDrive` for older clients.
   *
   * Returns a previous `privateDrive` pointer when it named a different
   * subject, so migration can union that drive's lists. The pointer is
   * captured before this write — otherwise migration would only ever see
   * the derived DID it just stored.
   */
  private async linkPrivateDrive(
    drive: Resource,
    agentSubject: string,
    agentName?: string,
  ): Promise<string | undefined> {
    // The user's saved-drives switcher list lives on the personal DRIVE itself
    // (the per-user home index), not on the Agent. Seed it with this drive so
    // it shows up in the switcher. This must be a second commit: the drive's
    // genesis commit is signed before this value exists, so it can't be part
    // of the creation commit.
    // Signing in runs this too. A write that changes nothing would make the
    // lists of the drive being opened wait for the local database.
    const listed = drive
      .getSubjects(server.properties.drives)
      .map(subject => this.normalizeSubject(subject));

    if (!listed.includes(this.normalizeSubject(drive.subject))) {
      drive.push(server.properties.drives, [drive.subject], true);
      await drive.save();
    }

    // Capture any local pointer before the server fetch. A failed GET
    // applies an error stub into the same map slot and would otherwise
    // erase the only copy of the old home subject.
    const prior = this._resources.get(agentSubject);
    const localPointer = prior?.isReady()
      ? (prior.get(core.properties.personalDrive) as string | undefined)
      : undefined;

    // Prefer a fresh server copy when we can get one. A stale/partial
    // local Agent (clientDb cache, previous incomplete load) would let
    // `set/save` commit a Loro snapshot that only carries the properties
    // we write here — `isA` / `publicKey` / `read` never make it into
    // the outgoing snapshot, and the edit form later errors with
    // "<class> is not a Class". HTTP (not WS): onboarding can still be
    // authenticated as a previous agent on the socket.
    let agentResource: Resource | undefined = prior?.isReady()
      ? prior
      : undefined;

    if (this.serverUrlWithoutSocket !== this.serverUrl) {
      try {
        agentResource = await this.fetchResourceFromServer(agentSubject, {
          noWebSocket: true,
        });

        if (agentResource.error) {
          throw agentResource.error;
        }
      } catch {
        // Offline / unhosted. An error stub is not usable — writing on
        // it would mint a partial Agent Loro doc. The derived DID is
        // identity; the pointer is only a cache for older clients.
        agentResource = prior?.isReady() ? prior : undefined;
      }
    }

    const oldPointer = agentResource?.isReady()
      ? ((agentResource.get(core.properties.personalDrive) as
          | string
          | undefined) ?? localPointer)
      : localPointer;

    if (!agentResource || !agentResource.isReady()) {
      return oldPointer && oldPointer !== drive.subject
        ? oldPointer
        : undefined;
    }

    // The fetch above can outlast a sign-in as another identity. The pointer
    // is only a cache for older clients, so leave it rather than write
    // agent A's resource while another agent is signed in.
    const current = this.getAgent()?.subject;

    if (!current || agentKeyOf(current) !== agentKeyOf(agentSubject)) {
      return oldPointer && oldPointer !== drive.subject
        ? oldPointer
        : undefined;
    }

    await agentResource.set(
      core.properties.personalDrive,
      drive.subject,
      false,
    );

    if (agentName) {
      await agentResource.set(core.properties.name, agentName, false);
      const currentIsA = (agentResource.get(core.properties.isA) ??
        []) as string[];

      if (!currentIsA.includes(core.classes.agent)) {
        await agentResource.set(
          core.properties.isA,
          [...currentIsA, core.classes.agent],
          false,
        );
      }
    }

    await agentResource.save();

    return oldPointer && oldPointer !== drive.subject ? oldPointer : undefined;
  }

  /**
   * Adds a non-personal (additional) drive to the saved-drives switcher list
   * on the agent's derived personal drive. Materializes that drive if needed.
   */
  private async addToSavedDrives(
    drive: Resource,
    privateDriveResource: Resource,
  ): Promise<void> {
    const already = privateDriveResource.getSubjects(server.properties.drives);

    if (!already.includes(drive.subject)) {
      privateDriveResource.push(server.properties.drives, [drive.subject]);
      await privateDriveResource.save();
    }
  }

  /**
   * Union any previous home's lists onto the derived drive and keep the old
   * drive as an ordinary workspace. Best-effort: does not block sign-in or
   * first write.
   *
   * Takes several candidates because the old home is recorded in two places
   * that go missing independently:
   *
   * - `privateDrive` on the Agent **resource** — absent whenever the server
   *   holding the account never wrote one, which is the common case for a
   *   self-hosted account whose drives were made ad hoc.
   * - `initialDrive` from the agent **secret** — the only record left on a
   *   device that has never seen the old drive, since it travels with the key
   *   rather than with any server's data.
   *
   * An account predating the derivation can have either, both, or (for a
   * genuinely new agent) neither.
   */
  private async maybeMigrateOldPrivateDrive(
    derived: Resource,
    candidates: (string | undefined)[],
  ): Promise<void> {
    const seen = new Set<string>([derived.subject]);

    for (const candidate of candidates) {
      if (!candidate || seen.has(candidate)) {
        continue;
      }

      seen.add(candidate);

      // Per candidate: one unreachable old home must not strand the other.
      await this.migrateOneOldPrivateDrive(derived, candidate);
    }
  }

  /** Union one old home's lists onto `derived`. See the caller for why. */
  private async migrateOneOldPrivateDrive(
    derived: Resource,
    oldPointer: string,
  ): Promise<void> {
    try {
      let old = this._resources.get(oldPointer);

      if (!old || !old.isReady()) {
        try {
          old = await withDeadline(
            this.fetchResourceFromServer(oldPointer, { noWebSocket: true }),
            LEGACY_FETCH_DEADLINE_MS,
            undefined,
          );
        } catch {
          return;
        }
      }

      // An old home is a drive. A secret's `initialDrive` can also name the
      // resource an invite led to, such as a folder: that is no home, and
      // listing it among the drives put it next to its own drive (#2992).
      if (!old || old.error || !old.hasClasses(server.classes.drive)) {
        return;
      }

      const listProps = [
        server.properties.drives,
        core.properties.sharedWithMe,
        'https://atomicdata.dev/properties/favorites',
      ];

      for (const prop of listProps) {
        const incoming = old.getSubjects(prop);
        const have = new Set(derived.getSubjects(prop));
        const missing = incoming.filter(s => s && !have.has(s));

        if (missing.length > 0) {
          derived.push(prop, missing, true);
        }
      }

      const drives = new Set(derived.getSubjects(server.properties.drives));

      if (!drives.has(oldPointer)) {
        derived.push(server.properties.drives, [oldPointer], true);
      }

      if (derived.hasUnsavedChanges()) {
        await derived.save();
      }
    } catch {
      // Migration is nice, not load-bearing.
    }
  }

  private readonly defaultOntologyRequests = new Map<string, Promise<void>>();

  /**
   * Creates the default Ontology unless the drive has one. Single-flight per
   * drive, and a connected store asks the server first: a device that has not
   * synced the drive yet sees no pointer and would add an Ontology (and move
   * the pointer) on every login.
   */
  private ensureDefaultOntology(drive: Resource): Promise<void> {
    const key = drive.subject;
    const pending = this.defaultOntologyRequests.get(key);

    if (pending) return pending;

    const request = (async () => {
      const prop = server.properties.defaultOntology;

      if (
        !drive.get(prop) &&
        this.serverConnected &&
        !this.isUnhostedSubject(key)
      ) {
        try {
          const fresh = await this.fetchResourceFromServer(key);
          const pointer = fresh.get(prop) as string | undefined;

          if (pointer) await drive.set(prop, pointer, false);
        } catch {
          // Offline or not found: fall through to the local answer.
        }
      }

      if (!drive.get(prop)) await this.createDefaultOntology(drive);
    })();
    const forget = () => this.defaultOntologyRequests.delete(key);
    this.defaultOntologyRequests.set(key, request);
    request.then(forget, forget);

    return request;
  }

  /**
   * Creates the drive's default Ontology (titled "Ontology"), links it via
   * `defaultOntology`, and saves the drive. New classes/properties created in
   * the drive (table Row classes, columns, …) are organized under it instead
   * of directly under the drive.
   */
  public async createDefaultOntology(drive: Resource): Promise<Resource> {
    const pointer = server.properties.defaultOntology;

    // One device makes a drive, but every device can find the private drive
    // without one.
    if (isSlotMintingEnabled() && isSlotOrigin(drive.subject)) {
      const seed = createSlotSeed({
        origin: drive.subject,
        ...standardSlots.ontology,
      });

      return this.getResource((await ensureSlot(this, seed, { pointer }))!);
    }

    const { isA, name, extra } = standardSlots.ontology;
    const ontology = await this.newResource({
      isA,
      parent: drive.subject,
      propVals: {
        [core.properties.name]: name,
        ...slotValues(extra),
      },
    });

    await ontology.save();

    await drive.set(pointer, ontology.subject);
    await drive.save();

    return ontology;
  }

  /**
   * Subjects in `drive` with this property (and value, if given), from the
   * local database alone. For a drive no server holds; throws when the database
   * cannot answer, which is not the same as finding nothing.
   */
  public async localDriveSubjects(
    drive: string,
    property?: string,
    value?: string,
  ): Promise<string[]> {
    // An in-memory Store has no database: the Store itself holds everything.
    if (!this.clientDb && this.inMemory) {
      const driveKey = this.normalizeSubject(drive);

      return [...this.resources.values()]
        .filter(
          r =>
            !r.new &&
            (property === undefined ||
              (value === undefined
                ? r.get(property) !== undefined
                : [r.get(property)].flat().includes(value))) &&
            this.normalizeSubject(this.driveOf(r.subject)) === driveKey,
        )
        .map(r => r.subject);
    }

    // On a page load this can be asked before the database is attached.
    await this.waitForClientDb();
    const local = await this.queryLocalDb({ drive, property, value });

    if (!local) {
      throw new Error(
        'Local database unavailable; refusing to infer that the drive holds nothing',
      );
    }

    return local.subjects;
  }

  /** See `SchemaStore.savedChildren` in `plugin-schema.ts`. */
  public async savedChildren(drive: string, parent: string): Promise<string[]> {
    const { readConnectionSubjects } = await import('./plugin-connection.js');

    return readConnectionSubjects(this, drive, core.properties.parent, parent);
  }

  /** Authoritative import/setup identity lookup; never infer absence from an incomplete cache. */
  public async findByLocalId(
    drive: string,
    parent: string,
    localId: string,
  ): Promise<Resource | undefined> {
    const local = this.readsLocally(drive);
    const { readConnectionSubjects } = await import('./plugin-connection.js');
    const subjects = await readConnectionSubjects(
      this,
      drive,
      core.properties.localId,
      localId,
    );

    const matches: Resource[] = [];

    for (const subject of subjects) {
      // A match the local database named is read from it. Until it is in
      // memory the store can't tell it belongs to an unhosted drive, so
      // `fetchResourceFromServer` would ask the origin (HTML from a static
      // app host, logged as "null is unreachable").
      const resource = local
        ? await this.getLocalResource(subject)
        : await this.fetchResourceFromServer(subject, { noWebSocket: true });
      if (resource.error) throw resource.error;
      const actualParent = resource.get(core.properties.parent);
      if (
        typeof actualParent === 'string' &&
        actualParent.split('?')[0] === parent.split('?')[0]
      )
        matches.push(resource);
    }

    if (!matches.length) return undefined;
    const { resolvedImportSubject } = await import('./import-resolution.js');
    const chosen = resolvedImportSubject(
      Object.fromEntries(matches.map(r => [r.subject, r.getPropVals()])),
    );
    if (!chosen)
      throw new Error('Ambiguous destination/localId; review all copies again');

    return matches.find(r => r.subject === chosen);
  }

  public async search(query: string, opts: SearchOpts = {}): Promise<string[]> {
    // Every parent is searched, locally and on the server (`/search?parents=`
    // takes a comma-joined list).
    const parentScope = opts.parents;
    const hasFilters = Object.keys(opts.filters ?? {}).length > 0;
    searchDebug('[search] search()', {
      query,
      hasFilters,
      parents: opts.parents,
      serverConnected: this._serverConnected,
      clientDbReady: this.clientDb?.isReady ?? false,
    });

    // Local hits come from the durable KV index in ClientDb (title,
    // description, Loro body, 1-edit prefix fuzzy, PropValSub filters).
    const clientDb = this.clientDb;
    const offline = !this._serverConnected && !opts.serverOnly;
    const limit = opts.limit ?? 30;

    // The local OPFS search can take a while on a large drive, so it must not
    // delay the hosted request: both start now and run concurrently.
    const localSearch: Promise<string[]> =
      !opts.serverOnly &&
      clientDb?.isReady &&
      typeof clientDb.search === 'function'
        ? Promise.resolve()
            .then(() =>
              clientDb.search(query, {
                limit,
                parents: parentScope,
                filters: opts.filters,
                includeTrashed: opts.includeTrashed,
                onIncomplete: opts.onIncomplete,
              }),
            )
            .then(hits => {
              if (hits.length > 0) {
                searchDebug('[search] local kv →', hits.length, hits);
                opts.onPartial?.(this.withoutDestroyed(hits));
              }

              return hits;
            })
            .catch(e => {
              // When the server can still answer, a broken local index must
              // not take the whole search down.
              if (offline) throw e;

              searchDebug('[search] local kv failed', e);

              return [] as string[];
            })
        : Promise.resolve([]);

    // Offline: hosted `/search` is unreachable. Return whatever the local
    // index has (empty if ClientDb is down).
    if (offline) {
      const kvResults = await localSearch;
      searchDebug('[search] OFFLINE kv →', kvResults.length, kvResults);

      return this.withoutDestroyed(kvResults);
    }

    if (opts.localOnly) {
      return this.withoutDestroyed(await localSearch);
    }

    // An unhosted drive is unknown to the host: asking it can only fail or
    // come back empty, and the local index already has everything.
    const scoped = [parentScope ?? []].flat();

    const hosted = scoped.filter(parent =>
      this.isLiveSyncedDrive(this.driveOfSubject(parent)),
    );

    if (scoped.length > 0 && !hosted.length) {
      return this.withoutDestroyed(await localSearch);
    }

    // Merge with hosted `/search` (same KV engine) so OPFS lag still
    // picks up hits the server already indexed.
    const searchSubject = buildSearchSubject(
      this.serverUrl,
      query,
      hosted.length === scoped.length ? opts : { ...opts, parents: hosted },
    );
    searchDebug('[search] server search →', searchSubject);
    // A search response belongs to this request. Only its embedded hits
    // belong in the resource cache and local database.
    const serverSearch = this.fetchResourceFromServer(searchSubject, {
      noWebSocket: true,
      transient: true,
    });
    // Avoid an unhandled rejection if the server fails while we still await
    // the local search.
    serverSearch.catch(() => undefined);

    const kvResults = await localSearch;
    let results: string[];

    try {
      const searchResource = await serverSearch;
      results = searchResource.get(server.properties.results) ?? [];

      // Either index is enough to report it. A server that does not is no
      // proof that nothing is missing: it only tells who may read every parent.
      if (searchResource.get(server.properties.searchIncomplete)) {
        opts.onIncomplete?.();
      }
    } catch (e) {
      // The host failing (404/401/500, unreachable) must not discard what the
      // local index found.
      if (kvResults.length === 0) throw e;

      searchDebug('[search] server search failed, using local hits', e);
      results = [];
    }

    searchDebug('[search] server search returned', results.length);

    return this.withoutDestroyed([
      ...new Set([...kvResults, ...results]),
    ]).slice(0, limit);
  }

  /**
   * Search answers come from two indexes (local and hosted) that can both lag
   * a destroy: the hosted one until the outbox delivered it, the local one
   * until a stale push re-wrote the row. A subject this store knows was
   * destroyed would only render as a "was destroyed" error row, so it never
   * reaches the caller.
   */
  private withoutDestroyed(subjects: string[]): string[] {
    return subjects.filter(subject => !this.isDestroyed(subject));
  }

  /**
   * Whether `exportCsv` makes the file on this device. A drive no server
   * hosts has its rows only here; any other Table goes through the server's
   * `/export`, which holds every row even when this device has not synced
   * them all.
   */
  public exportsCsvLocally(subject: string): boolean {
    return this.noServer || this.readsSubjectLocally(subject);
  }

  /**
   * A Table and its rows as CSV, made by the local database with the same
   * exporter as the server's `/export` (`atomic_lib::export`).
   */
  public async exportCsv(
    subject: string,
    { displayRefsAsName = true }: { displayRefsAsName?: boolean } = {},
  ): Promise<{ filename: string; csv: string }> {
    const db = (await this.waitForClientDb()) ? this.clientDb : undefined;

    if (!db || (!db.isReady && !(await db.waitForReady()))) {
      throw new Error('The local database is not available to export from');
    }

    if (!db.exportCsv) {
      throw new Error(
        'This app cannot export a table yet. Open the table in a browser to export it.',
      );
    }

    const { name, csv } = await db.exportCsv(subject, displayRefsAsName);

    return { filename: csvFilename(name), csv };
  }

  /**
   * Whether `semanticSearch` over `parents` runs on this device. The vector
   * index lives on the server, which does not hold an unhosted drive, so
   * there it falls back to the local text index: it matches words, not
   * meaning.
   */
  public semanticSearchIsLocal(parents?: string | string[]): boolean {
    if (this.noServer) return true;

    const scoped = [parents ?? []].flat();

    return scoped.length > 0 && scoped.every(p => this.readsSubjectLocally(p));
  }

  public async semanticSearch(
    query: string,
    opts: SemanticSearchOpts = {},
  ): Promise<{ subject: string; chunk: string }[]> {
    if (this.semanticSearchIsLocal(opts.parents)) {
      const text = opts.text_query ?? query;
      const limit = opts.limit ?? 30;
      const search = (words: string) =>
        this.search(words, {
          parents: opts.parents,
          limit,
          localOnly: true,
          filters: opts.isA ? { [core.properties.isA]: opts.isA } : undefined,
        });
      let subjects = await search(text);

      // The local index wants every word in one resource, which a question
      // ("what did I note about boiling?") rarely has. Then rank resources by
      // how many of its words they hold.
      const words = [
        ...new Set(
          text
            .toLowerCase()
            .split(/[^\p{L}\p{N}]+/u)
            .filter(word => word.length > 2),
        ),
      ].slice(0, 8);

      if (subjects.length === 0 && words.length > 1) {
        const counts = new Map<string, number>();

        for (const hits of await Promise.all(words.map(search))) {
          for (const hit of hits) counts.set(hit, (counts.get(hit) ?? 0) + 1);
        }

        subjects = [...counts]
          .sort((a, b) => b[1] - a[1])
          .map(([subject]) => subject)
          .slice(0, limit);
      }

      return Promise.all(
        subjects.map(async subject => ({
          subject,
          chunk: matchingText(await this.getResource(subject), text),
        })),
      );
    }

    const vectorSearchSubject = buildSemanticSearchSubject(
      this.serverUrl,
      query,
      opts,
    );
    const vectorSearchResource = await this.fetchResourceFromServer(
      vectorSearchSubject,
      {
        noWebSocket: true,
      },
    );
    const results = vectorSearchResource.get(server.properties.results) ?? [];
    const chunks =
      vectorSearchResource.get(server.properties.searchChunks) ?? [];

    if (!Array.isArray(chunks) || results.length !== chunks.length) {
      throw new Error('Results and chunks length mismatch');
    }

    return results.map((result, index) => ({
      subject: result,
      chunk: chunks[index] as string,
    }));
  }

  /** Checks if a subject is free to use */
  public async checkSubjectTaken(subject: string): Promise<boolean> {
    const r = this.resources.get(subject);

    if (r?.isReady() && !r?.new) {
      return true;
    }

    if (this.noServer) {
      return !!(await this.fetchResourceFromClientDb(subject))?.isReady();
    }

    try {
      const signInfo = this.agent
        ? { agent: this.agent, serverURL: this.getServerUrl() }
        : undefined;

      const { createdResources } = await this.client.fetchResourceHTTP(
        subject,
        {
          method: 'GET',
          signInfo,
        },
      );

      if (createdResources.find(res => res.subject === subject)?.isReady()) {
        return true;
      }
    } catch (_) {
      // If the resource doesn't exist, we can use it
    }

    return false;
  }

  /**
   * Checks is a set of URL parts can be combined into an available subject.
   * Will retry until it works.
   */
  public async buildUniqueSubjectFromParts(
    parts: string[],
    parent?: string,
  ): Promise<string> {
    const path = parts.map(part => stringToSlug(part)).join('/');
    const parentUrl = parent ?? this.getServerUrl();

    return this.findAvailableSubject(path, parentUrl);
  }

  /**
   * Creates a placeholder subject for a brand-new resource. When the current
   * agent is DID-based, returns a temporary `_new:{random}` key that gets
   * replaced with the real `did:ad:...` on first save. Otherwise builds a
   * random HTTP subject under `parent` or the server root.
   *
   * @deprecated Use `store.newResource({ parent, isA, deferGenesis: true })`
   * and read `resource.subject`: the resource gets its final subject up front
   * and is never renamed. Kept for backward compatibility; nothing in the
   * library or app calls it any more.
   */
  public createSubject(parent?: string): string {
    const agentSubject = this.getAgent()?.subject;

    if (!!agentSubject && isAgentSubject(agentSubject)) {
      return `_new:${this.randomPart()}`;
    }

    return this.createHTTPSubject(parent ?? this.serverUrl);
  }

  /**
   * A unique, non-resource identifier — a plain unique string for callers that
   * need one but are NOT creating an Atomic resource (e.g. AI SDK message ids).
   * Never a `_new:` or `did:ad:` subject, so it can't be mistaken for one.
   */
  public newLocalId(): string {
    return ulid();
  }

  /**
   * Mint a resource's identity from a self-verifying genesis certificate
   * (mirrors `lib/src/commit.rs::create_did`). The DID is the agent's signature
   * over the cert, so the resource carries its real `did:ad:` from creation —
   * no `_new:` placeholder, no post-sign rename. `parent`/`drive` are the
   * immutable birth context (empty string when absent). Returns the DID and the
   * base64url cert to store inline as the `genesis` propval.
   */
  private async mintCertDid(
    parent: string,
    drive: string,
    createdAt = Date.now(),
  ): Promise<{ did: string; certB64: string }> {
    const agent = this.getAgent();

    if (!agent) {
      throw new Error(
        'Cannot create a DID resource without an agent. Set an agent on the store first.',
      );
    }

    const cert: GenesisCert = {
      version: GENESIS_VERSION_V1,
      signerPubkey: decodeB64(await agent.getPublicKey()),
      createdAt,
      nonce: crypto.getRandomValues(new Uint8Array(16)),
      parent: canonicalizeScheme(parent),
      drive: canonicalizeScheme(drive),
    };
    const certBytes = encodeGenesisCert(cert);

    return {
      did: subjectForSignature(await agent.signBytes(certBytes)),
      certB64: encodeB64Url(certBytes),
    };
  }

  private async mintFromCert(
    cert: GenesisCert,
  ): Promise<{ did: string; certB64: string }> {
    const agent = this.getAgent();

    if (!agent) {
      throw new Error(
        'Cannot create a DID resource without an agent. Set an agent on the store first.',
      );
    }

    const certBytes = encodeGenesisCert(cert);

    return {
      did: subjectForSignature(await agent.signBytes(certBytes)),
      certB64: encodeB64Url(certBytes),
    };
  }

  /** The agent's derived personal-drive DID. Same key → same subject. */
  public async privateDriveSubject(): Promise<string> {
    const agent = this.getAgent();

    if (!agent) {
      throw new Error('Cannot derive a personal drive without an agent');
    }

    return this.resolvePrivateDriveSubject(agent);
  }

  /**
   * `Agent.privateDriveSubject`, with one fallback: an agent restored from a
   * non-extractable keypair that was stored before the derived subject was
   * recorded beside it (a session predating that field) can neither read the
   * cached value nor recompute it. The pointer `linkPrivateDrive` wrote onto
   * the Agent resource is the durable copy, so read it from there — local
   * copy first, then the server — and cache it on the agent for this session.
   * Without this, every returning account on such a device fails at "Cannot
   * work out this account's private drive" instead of opening its home.
   */
  private async resolvePrivateDriveSubject(agent: Agent): Promise<string> {
    try {
      return await agent.privateDriveSubject();
    } catch (error) {
      if (!agent.subject) throw error;

      const pointer = await this.personalDrivePointer(agent.subject);

      if (!pointer) throw error;

      agent.privateDrive = pointer;

      return pointer;
    }
  }

  /** The `personalDrive` recorded on the Agent resource, if any. */
  private async personalDrivePointer(
    agentSubject: string,
  ): Promise<string | undefined> {
    const read = (resource: Resource | undefined) =>
      resource?.isReady()
        ? (resource.get(core.properties.personalDrive) as string | undefined)
        : undefined;

    const local = read(this._resources.get(agentSubject));

    if (local) return local;

    try {
      return read(
        await this.fetchResourceFromServer(agentSubject, {
          noWebSocket: true,
        }),
      );
    } catch {
      return undefined;
    }
  }

  /**
   * Materialize the derived personal drive if needed and return it.
   * Repeat genesis for the same subject merges on the server.
   */
  public async ensurePrivateDrive(
    name = 'My drive',
    opts: Omit<CreateDriveOpts, 'personal'> = {},
  ): Promise<Resource> {
    // `createDrive` returns the drive untouched when this device has it, which
    // is what keeps this from renaming a home the user has titled.
    return this.createDrive(name, {
      ...opts,
      personal: true,
    });
  }

  /**
   * True when the resource carries enough state to stand on its own: a
   * class, or any property beyond the server-managed skeleton
   * (`SERVER_MANAGED_PROPS`) that `rebuildCacheFromLoro` preserves. A
   * resource that passes this is worth more than a failed
   * fetch — it renders, and the alternative is showing the user nothing.
   */
  private hasRenderableContent(resource: Resource | undefined): boolean {
    if (!resource) return false;

    if (resource.get(core.properties.isA)) return true;

    return resource
      .getEntries()
      .some(([prop]) => !SERVER_MANAGED_PROPS.has(prop));
  }

  private readonly reads = new ResourceReads({
    normalize: subject => this.normalizeSubject(subject),
    failEntry: (subject, error) => {
      if (!this.getResolved(subject)) {
        this.addResource(new Resource(this.resolveSubject(subject)), {
          skipCommitCompare: true,
        });
      }

      this.failResource(subject, error);

      return this.getResolved(subject)!;
    },
    hydrate: (subject, parsed, snapshot) => {
      if (!this.hydrateResourceFromJson(subject, parsed, snapshot))
        return false;

      // A server-managed skeleton still needs fetching.
      const resource = this.resources.get(subject);
      if (this.hasRenderableContent(resource)) return true;
      if (resource) resource.loading = true;

      return false;
    },
  });

  /** Prefer the local database, then try the host when it can answer. */
  private async fetchResourceWithLocalFallback(
    subject: string,
    opts: FetchOpts = {},
  ): Promise<void> {
    // Two authorities should never queue behind a busy worker. The installed
    // host already has its vocabulary. Foreign HTTP profiles can show a cached
    // copy while their origin answers, even during legacy sign-in.
    const localOnly = !!opts.drive && this.isUnhostedDrive(opts.drive);
    const vocabulary = isEmbeddedVocabulary(subject);
    const foreign =
      !localOnly &&
      !vocabulary &&
      !this.noServer &&
      /^https?:\/\//.test(subject) &&
      (!this.serverUrl ||
        new URL(subject).origin !== new URL(this.serverUrl).origin) &&
      !this.isUnhostedSubject(subject);

    if (foreign || (!localOnly && vocabulary && this._serverConnected)) {
      if (foreign) void this.reads.local(subject).catch(() => undefined);

      try {
        const remote = await this.fetchResourceFromServer(subject, opts);
        if (vocabulary || !isTransportError(remote.error)) return;
      } catch (e) {
        if (e instanceof RequestCancelledError) throw e;
        if (foreign && !isTransportError(e)) throw e;
      }
    }

    const serverFirst = this.serverAnswersFirst(subject);
    if (serverFirst && (await this.readServerFirst(subject, opts))) return;

    // One deadline across handoffs. Offline the worker is the only source.
    const read = this.reads.forRender(subject);
    const local = await this.unlessServerFirst(
      this._serverConnected
        ? withDeadline(read, this.localReadDeadlineMs(), undefined)
        : read,
      () => this.serverAnswersFirst(subject),
    );

    // The database turned out to be new while this read waited for it.
    if (!local && !serverFirst && this.serverAnswersFirst(subject)) {
      return this.fetchResourceWithLocalFallback(subject, opts);
    }

    // A first render can predate the database attachment.
    const checkLocalBeforeFailure = async () =>
      local === undefined && (await this.waitForClientDb())
        ? this.reads.forRender(subject)
        : local;

    // An unhosted subject must never leave the device.
    if (
      localOnly ||
      !this.canFetch(subject) ||
      this.isUnhostedSubject(subject)
    ) {
      if (
        !(await checkLocalBeforeFailure()) &&
        !(await this.fetchThroughHost(subject))
      ) {
        this.failResource(subject, this.missingLocalResource(subject));
      }

      return;
    }

    const placeholder = this.getResolved(subject);

    try {
      // A reconnect can take a few seconds. A store with no socket (e.g.
      // Node) can go straight to HTTP for an HTTP subject.
      const awaitingSocket =
        !this._serverConnected &&
        (isAtomicIdentifier(subject) || this.getWebSocketForSubject(subject));

      if (local) {
        // Live drive subscriptions update cached resources. Agents belong
        // to no drive, and a drive this device does not sync gets no live
        // updates either, so revalidate those once per online session.
        if (
          awaitingSocket ||
          this._revalidated.has(subject) ||
          !(isAgentSubject(subject) || (await this.inUnsyncedDrive(subject)))
        ) {
          return;
        }

        this._revalidated.add(subject);
      } else if (
        awaitingSocket &&
        !(await this.unlessServerFirst(
          this.waitForServerConnected(5000),
          () => !serverFirst && this.serverAnswersFirst(subject),
        ))
      ) {
        if (!serverFirst && this.serverAnswersFirst(subject)) {
          return await this.fetchResourceWithLocalFallback(subject, opts);
        }

        // Someone else may have created or restored this resource while
        // we waited. Never replace that answer with an offline error.
        const current = this.resources.get(subject);
        const resolved = current && current.loading === false && !current.error;
        if ((await checkLocalBeforeFailure()) || resolved) return;

        // A down socket says nothing about reachability over HTTP. Skip
        // origins known to run no node, which would answer with index.html.
        const reason =
          isAtomicIdentifier(subject) &&
          this.serverUrlWithoutSocket === this.serverUrl
            ? 'skipped'
            : await this.fetchOverHttpOnce(subject, opts);

        if (reason !== 'answered') {
          this.failResource(
            subject,
            new AtomicError(
              reason === 'unreachable'
                ? NOT_AVAILABLE_SERVER_UNREACHABLE_MESSAGE
                : NOT_AVAILABLE_LOCALLY_MESSAGE,
              ErrorType.Transport,
            ),
          );
        }

        return;
      }

      await this.fetchResourceFromServer(subject, opts);
    } catch (e) {
      if (e instanceof RequestCancelledError) {
        if (e instanceof RetiredSocketError) throw e;

        // A shared GET_MANY can be cancelled without a single GET ever
        // settling this render. Never fail a replacement or a completed read.
        if (placeholder?.loading && this.getResolved(subject) === placeholder) {
          this.failResource(subject, e);
        }

        throw e;
      }

      if (await checkLocalBeforeFailure()) return;

      // A local creation or restore may have raced the server failure.
      const current = this.resources.get(subject);
      if (current?.isReady() && this.hasRenderableContent(current)) return;

      this.failResource(
        subject,
        e instanceof Error ? e : new Error('Resource fetch failed'),
      );
    }
  }

  /**
   * The local copy that outranks a server's "not found". Until a resource is
   * read here nothing says its drive is unhosted, so a local read slower than
   * its deadline, or a database still opening, sends the question to a server
   * that cannot know the answer. Let that read finish (the worker bounds it)
   * before believing the server.
   */
  private async unhostedCopy(
    subject: string,
    error: unknown,
  ): Promise<Resource | undefined> {
    if (this.unhostedDrives.size === 0 || !isNotFound(error as Error)) return;

    if (!this.isUnhostedSubject(subject)) {
      await this.waitForClientDb();
      await this.reads.local(this.resolveSubject(subject)).catch(() => false);
    }

    const resource = this.getResolved(subject);

    return resource?.isReady() && this.isUnhostedSubject(subject)
      ? resource
      : undefined;
  }

  /** `work`, which reads `subject` from the server, or a rejection when it
   *  takes so long that the local database should be tried. */
  public async withinServerFirstDeadline<T>(
    subject: string,
    work: Promise<T>,
  ): Promise<T> {
    try {
      return await withinTime(work, SERVER_FIRST_DEADLINE_MS);
    } catch (e) {
      this.reads.markStalled(this.normalizeSubject(subject));
      throw e;
    }
  }

  /** The read of {@link serverAnswersFirst}. False when the server could not
   *  answer: the caller then goes on with the local database. */
  private async readServerFirst(
    subject: string,
    opts: FetchOpts,
  ): Promise<boolean> {
    try {
      const { error } = await this.withinServerFirstDeadline(
        subject,
        this.fetchResourceFromServer(subject, opts),
      );
      if (!error) return true;

      if (!isTransportError(error)) {
        // Another tab on this database may have made it meanwhile.
        await this.reads.forRender(subject).catch(() => undefined);

        return true;
      }
    } catch (e) {
      if (e instanceof RetiredSocketError) throw e;
    }

    const resource = this.getResolved(subject);

    if (resource?.error && !this.hasRenderableContent(resource)) {
      resource.error = undefined;
      resource.loading = true;
      this.notify(resource);
    }

    return false;
  }

  /**
   * Bring a resource that is already on screen up to date, without putting it
   * back to loading: from the local database, which can hold this device's
   * unsynced edits, or else from the server.
   */
  public async revalidate(subject: string): Promise<void> {
    const resolved = this.resolveSubject(subject);

    try {
      if (
        !this.serverAnswersFirst(resolved) &&
        (await this.unlessServerFirst(this.waitForClientDb(), () =>
          this.serverAnswersFirst(resolved),
        )) &&
        (await this.reads.forRender(resolved))
      ) {
        return;
      }

      // On the socket no change can fall between the answer and the
      // subscription. There is no hurry: the resource is shown already.
      await this.waitForServerConnected(5000);
      await this.fetchResourceFromServer(resolved);
    } catch {
      // What is shown stays; a reconnect or a later read tries again.
    }
  }

  /**
   * Whether `subject` is stamped with a drive whose root this device does not
   * hold: one that is not open, or that the reader may read only a part of.
   * A sync of that part does not say when a resource was deleted or closed to
   * them (the server cannot tell them which), so a read asks (#2995).
   */
  private async inUnsyncedDrive(subject: string): Promise<boolean> {
    const drive = this.getResolved(subject)?.get(
      'https://atomicdata.dev/properties/drive',
    );
    if (typeof drive !== 'string' || !drive) return false;
    const normalized = this.normalizeSubject(drive);

    if (normalized === subject || this.isUnhostedDrive(normalized)) {
      return false;
    }

    if (this.getResolved(normalized)?.isReady()) return false;

    const row = await this.clientDb
      ?.getResourceWithSnapshot(normalized)
      .catch(() => undefined);

    return !!row && !row.jsonAd && !row.snapshot;
  }

  /**
   * A page with no server of its own (`noServer`) cannot fetch a web address,
   * such as a class of someone's ontology: the host app does, and keeps it.
   * Not part of a local read, which has to be able to say "not here".
   */
  private async fetchThroughHost(subject: string): Promise<Resource | null> {
    if (!this.noServer || !/^https?:\/\//.test(subject)) return null;
    const lookup = await nativeHostOf({
      getClientDb: () => this.clientDb,
    })?.fetchMissing(subject);

    return lookup === 'found' ? this.fetchResourceFromClientDb(subject) : null;
  }

  private missingLocalResource(subject: string): AtomicError {
    return this.canFetch(subject)
      ? new AtomicError(UNHOSTED_NOT_FOUND_MESSAGE, ErrorType.Transport)
      : new AtomicError(notInHostStoreMessage(subject), ErrorType.NotFound);
  }

  /**
   * Parse a JSON-AD string from the local DB and hydrate it into the store.
   * Used by collection page loads so members have their propvals available
   * for client-side sorting before the consumer's individual fetches happen.
   */
  public hydrateResourceFromJsonAd(subject: string, jsonAd: string): boolean {
    try {
      const parsed = JSON.parse(jsonAd) as Record<string, unknown>;

      return this.hydrateResourceFromJson(subject, parsed);
    } catch {
      return false;
    }
  }

  private hydrateResourceFromJson(
    subject: string,
    parsed: Record<string, unknown>,
    snapshot?: Uint8Array | null,
  ): boolean {
    // `removeResource` tombstoned this subject in OPFS, but the worker may
    // not have processed that yet when a read races the delete. Whatever is
    // still on disk is the pre-delete state; do not bring it back into
    // memory. Report "handled" so the caller does not fall back to a server
    // fetch that would resurrect it either.
    if (this.hasPendingDestroy(subject)) return true;

    const existing = this.getResolved(subject);

    // Don't overwrite a resource that has a Loro snapshot with one that doesn't.
    if (
      existing &&
      existing.get(commits.properties.loroUpdate) &&
      !parsed[commits.properties.loroUpdate] &&
      !snapshot?.length
    ) {
      return true;
    }

    // Don't clobber an in-memory resource that has unsaved local edits
    // — `hydrateOfflineReplay` would overwrite the in-flight Loro state
    // with the (older) clientDb snapshot. The signal is in-memory only:
    // `hasUnsavedChanges()` (`_dirty` between a `set()` and the next
    // drain).
    //
    // We deliberately do NOT gate on `hasPendingCommits` (the outbox
    // genesis/dirty bit): that survives a reload, so on
    // a cold load a freshly-created placeholder for an offline-saved
    // resource has `hasPendingCommits === true` but NO in-memory state
    // to protect. Gating on it skipped `hydrateOfflineReplay`, leaving
    // the placeholder stuck `loading: true` forever (offline file
    // upload never rendered; the snapshot import populated the doc but
    // `loading` never cleared). clientDb already holds the offline
    // state, so hydrating from it RESTORES the edit — it doesn't clobber
    // it.
    if (existing?.hasUnsavedChanges()) {
      return true;
    }

    this.hydrateOfflineReplay(subject, parsed, snapshot);

    // If the outbox holds a dirty bit for this subject (offline edit
    // restored after a reload), kick a drain now that the resource
    // is finally in the store. Without this nudge the drain would
    // either: (a) never fire — `hydrateOfflineReplay` doesn't go
    // through `set()`, so the Loro subscriber that normally schedules
    // drains stays silent; (b) have fired earlier (in
    // `setClientDb`'s auto-trigger) when the resource wasn't loaded
    // yet, hit the "no resource" cold-drain branch, and bailed.
    if (this.outbox.hasPending(subject)) {
      this.scheduleOutboxDrain();
    }

    return true;
  }

  /**
   * Always fetches the resource from the server then adds it to the store.
   */
  /** Read authoritative server values without merging optimistic local edits.
   * Use when confirming a reviewed operation, not for ordinary cached reads. */
  public async readServerSnapshot(
    subject: string,
    /** Signed requests go here: only pass a server the person uses. */
    serverURL = this.getServerUrl(),
  ): Promise<Readonly<ReturnType<Resource['getPropVals']>>> {
    const agent = this.getAgent();
    const { resource } = await this.client.fetchResourceHTTP(subject, {
      signInfo: agent ? { agent, serverURL } : undefined,
      serverURL,
    });
    if (resource.error) throw resource.error;

    return resource.getPropVals();
  }

  private isUnreachableLoopback(
    subject: string,
    serverURL = this.serverUrl,
  ): boolean {
    return isUnreachableLoopbackSubject(
      subject,
      globalThis.location?.hostname,
      serverURL,
    );
  }

  private localNetworkListener?: () => void;

  /**
   * Once the person agrees for an origin, fetch what
   * {@link holdLocalNetworkRequest} held there. Subjects on other origins stay
   * held. One subscription per store, kept: a held subject may get its error
   * only after the first change fires.
   */
  private refetchAfterLocalNetworkConsent(): void {
    if (this.localNetworkListener) return;

    this.localNetworkListener = onLocalNetworkChange(() => {
      for (const [subject, resource] of this.resources.entries()) {
        if (
          !isLocalNetworkHeldError(resource.error) ||
          !hasLocalNetworkConsent(subject)
        ) {
          continue;
        }

        resource.error = undefined;
        resource.loading = true;
        this.notify(resource);
        this.fetchResourceFromServer(subject).catch(e => {
          if (e instanceof RetiredSocketError) return;
          resource.loading = false;
          resource.setError(asError(e));
          this.notify(resource);
        });
      }
    });
  }

  public async fetchResourceFromServer<C extends OptionalClass = UnknownClass>(
    /** The resource URL to be fetched */
    subject: string,
    opts: {
      /**
       * Fetch it from the `/path` endpoint of your server URL. This effectively
       * is a proxy / cache.
       */
      fromProxy?: boolean;
      /** Drive owning this read, including members not yet cached here. */
      drive?: string;
      /** Ask this server instead of the drive's own, and sign the read for it.
       * Only for an origin the app itself trusts (its embedded node, a host the
       * account names): never one that a resource or a query names. */
      trustedServer?: string;
      /** Overwrites the existing resource and sets it to loading. */
      setLoading?: boolean;
      /** Do not use WebSockets, use HTTP(S) */
      noWebSocket?: boolean;
      /** @internal Skip publishing the primary HTTP query result. Returns what
       * the server answered, never a copy this store already had. */
      transient?: boolean;
      /** HTTP Method, defaults to GET */
      method?: 'GET' | 'POST';
      /** HTTP Body for POSTing */
      body?: ArrayBuffer | string;
      /** Overwrites existing Loro state instead of merging */
      forceOverride?: boolean;
    } = {},
  ): Promise<Resource<C>> {
    // Embedded pilot vocabulary must resolve through the installed host, not
    // depend on a public catalog deployment being available.
    if (isEmbeddedVocabulary(subject)) {
      opts = { ...opts, fromProxy: true, noWebSocket: true };
    }

    const normalizedSubject = this.normalizeSubject(subject);

    // A server cannot refresh a browser-only resource. In particular, explicit
    // refresh callers must not turn a valid local drive into a server 404.
    // Without a server the client database is the authority: "refresh from
    // the server" is a read from it.
    if (
      (!opts.trustedServer && !this.canFetch(normalizedSubject, opts.drive)) ||
      (!!opts.drive && this.isUnhostedDrive(opts.drive)) ||
      this.isUnhostedSubject(normalizedSubject) ||
      (!opts.trustedServer &&
        isAtomicIdentifier(normalizedSubject) &&
        this.readsLocally(opts.drive ?? this.driveOfSubject(normalizedSubject)))
    ) {
      const local = this.resources.get(normalizedSubject);
      // An override asks for what the database holds now: the host wrote
      // behind this page's back (a write as an app), so the copy kept here is
      // the one from before it.
      const reread = this.noServer && opts.forceOverride;
      if (local?.isReady() && !reread) return local as Resource<C>;
      const stored = await this.fetchResourceFromClientDb(normalizedSubject, {
        replace: reread,
      });
      if (stored) return stored as Resource<C>;
      if (local?.isReady()) return local as Resource<C>;
      const brought =
        (await this.fetchThroughHost(normalizedSubject)) ??
        (!this.noServer &&
          (await this.fetchPropertyFromClassHost(normalizedSubject)));
      if (brought) return brought as Resource<C>;
      throw this.missingLocalResource(normalizedSubject);
    }

    if (isTemporarySubject(normalizedSubject)) {
      const existing = this.resources.get(normalizedSubject);

      if (existing) {
        existing.loading = false;

        return existing as Resource<C>;
      }

      const local = new Resource<C>(normalizedSubject, true);
      local.loading = false;
      this.addResource(local, { skipCommitCompare: true });

      return local;
    }

    const fetch = async () =>
      ((await this.fetchPropertyFromClassHost(normalizedSubject)) as
        | Resource<C>
        | undefined) ??
      this._fetchResourceFromServerImpl<C>(subject, normalizedSubject, opts);
    // Writes and explicit loading refreshes each need their own round trip.
    const request =
      opts.method === 'POST' || opts.transient
        ? fetch()
        : this.reads.fetch(
            normalizedSubject,
            fetch,
            opts.setLoading ||
              // Asked of another host than the read it would join.
              (opts.fromProxy && !isEmbeddedVocabulary(subject)) ||
              // The socket can answer what a hanging request does not.
              // Without one there is only that request to wait for.
              (this._serverConnected &&
                this.reads.isStalled(normalizedSubject)),
          );
    const pending = this.getResolved(normalizedSubject);

    try {
      return (await request) as Resource<C>;
    } catch (error) {
      // The old socket's shared read has left the request map. Release
      // only its own placeholder, never a result delivered by the new
      // node. Mounted readers can request it again on the current route.
      // Do not replay a departed drive's children on another server.
      if (
        error instanceof RetiredSocketError &&
        pending?.loading &&
        !this.reads.pending(normalizedSubject) &&
        this.getResolved(normalizedSubject) === pending
      ) {
        if (
          this.hasRenderableContent(pending) ||
          pending.hasPendingCommits ||
          pending.hasUnsavedChanges()
        ) {
          pending.loading = false;
        } else {
          this.evictResource(normalizedSubject, false);
        }

        this.notify(pending);
      }

      throw error;
    }
  }

  /** @internal The query whose rows are being put in the store right now. Its
   * list is about to show them in order, so they are no news to it. */
  public queryBeingApplied: string | undefined;

  private async _fetchResourceFromServerImpl<
    C extends OptionalClass = UnknownClass,
  >(
    subject: string,
    normalizedSubject: string,
    opts: NonNullable<Parameters<Store['fetchResourceFromServer']>[1]>,
  ): Promise<Resource<C>> {
    const serverURL =
      opts.trustedServer ??
      (opts.drive
        ? this.serverForDriveRead(normalizedSubject, opts.drive)
        : this.serverForSubject(normalizedSubject));

    // Never ask the network for a loopback subject a hosted page cannot reach:
    // it only triggers a local-network prompt and a CORS error.
    if (this.isUnreachableLoopback(normalizedSubject, serverURL)) {
      throw new AtomicError(
        `Not fetched: ${normalizedSubject} is on this device's loopback address, which a hosted page cannot reach.`,
        ErrorType.Transport,
      );
    }

    // A subject on the home network (a private address, a `.local` host)
    // waits until the person agreed to the browser's local network prompt.
    if (
      /^https?:\/\//.test(normalizedSubject) &&
      holdLocalNetworkRequest(normalizedSubject, serverURL)
    ) {
      this.refetchAfterLocalNetworkConsent();
      throw localNetworkHeldError(normalizedSubject);
    }

    if (opts.setLoading) {
      const newR = new Resource<C>(subject);
      newR.loading = true;
      this.addResource(newR, { skipCommitCompare: true });
    }

    const fetchSubject =
      subject.startsWith('http') || isAtomicIdentifier(subject)
        ? subject
        : new URL(subject, serverURL).toString();

    const ws =
      serverURL === this.serverUrl
        ? this.getWebSocketForSubject(fetchSubject)
        : undefined;

    // While the server streams a drive pull to the socket, an answer there
    // waits behind the whole pull; HTTP answers beside it.
    if (
      !opts.fromProxy &&
      !opts.noWebSocket &&
      supportsWebSockets() &&
      ws?.readyState === WebSocket.OPEN &&
      !ws.receivingPull
    ) {
      try {
        await ws.fetch(fetchSubject);
      } catch (error) {
        if (error instanceof RetiredSocketError) throw error;
        // A hook may already have installed a loading placeholder. Settle it
        // so concurrent getResource callers receive the failure, not a timeout.
        const pending = this.getResolved(subject);
        const unsettled = pending && !this.hasRenderableContent(pending);
        const local = await this.unhostedCopy(subject, error);
        if (local) return local as Resource<C>;

        if (unsettled && this.getResolved(subject) === pending) {
          this.failResource(subject, asError(error));

          return pending as Resource<C>;
        }

        throw error;
      }
    } else {
      const signInfo = this.agent
        ? { agent: this.agent, serverURL }
        : undefined;

      const fetchVia = (fromProxy: boolean) =>
        this.client.fetchResourceHTTP(fetchSubject, {
          from: fromProxy ? serverURL : undefined,
          method: opts.method,
          body: opts.body,
          signInfo,
          serverURL,
        });

      // Only plain documents, the shape of a vocabulary term. A query or
      // collection URL is an endpoint on that server, whose errors mean
      // something to the caller (an old server refusing `drive`, say).
      const foreignOrigin =
        !opts.fromProxy && opts.method !== 'POST' && !fetchSubject.includes('?')
          ? this.foreignHttpOrigin(fetchSubject)
          : undefined;
      const proxyFirst =
        foreignOrigin !== undefined && this._proxiedOrigins.has(foreignOrigin);

      let result = await fetchVia(!!opts.fromProxy || proxyFirst);

      // A foreign origin that could not answer (down, blocked by CORS, 5xx):
      // ask the own server, which fetches external vocabulary on first use
      // and keeps it. When the proxy was tried first (it served this origin
      // before) and failed, try the origin itself instead. Either way one
      // extra attempt, never a loop. The result then takes the same path
      // below as a direct answer, so it is stored and cached the same way.
      if (
        foreignOrigin !== undefined &&
        !result.cancelled &&
        isProxyWorthyError(result.resource.error) &&
        // The origin failed moments ago, and so did the proxy then: had it
        // answered, the origin would be in `_proxiedOrigins` (`proxyFirst`).
        (proxyFirst || !isOriginBackoffError(result.resource.error))
      ) {
        const retried = await fetchVia(!proxyFirst);

        if (!retried.cancelled && !retried.resource.error) {
          if (proxyFirst) {
            this._proxiedOrigins.delete(foreignOrigin);
          } else {
            this._proxiedOrigins.add(foreignOrigin);
          }

          result = retried;
        }
      }

      const { resource, createdResources, cancelled } = result;

      if (cancelled) {
        const cached = this.resources.get(normalizedSubject);
        if (cached?.isReady() && !opts.transient) return cached as Resource<C>;

        throw new RequestCancelledError(`Resource fetch cancelled: ${subject}`);
      }

      // `fetchResourceHTTP` reports failure by returning an EMPTY resource
      // carrying the error. Applying that when the server was merely
      // unreachable transplants the error onto the copy we already
      // hydrated (`Resource.merge` copies `error` while keeping propvals),
      // so the UI renders the resource's own avatar and title next to
      // "Error loading resource" — and nothing clears it. An unreachable
      // server is no evidence about the resource: keep what we have and
      // let the reconnect refetch settle it.
      if (
        !opts.transient &&
        isTransportError(resource.error) &&
        this.hasRenderableContent(this.resources.get(normalizedSubject))
      ) {
        const existing = this.resources.get(normalizedSubject)!;
        existing.loading = false;
        this.notify(existing);

        return existing as Resource<C>;
      }

      const local = await this.unhostedCopy(normalizedSubject, resource.error);
      if (local) return local as Resource<C>;

      // Single chokepoint: the JSONADParser already hydrated each
      // resource, so we use the `resource:` ingress on
      // `applyIncoming` instead of calling `addResources` directly.
      // The `subject` arg becomes the alias if it differs from the
      // resolved subject (e.g. POST endpoint that returns the
      // canonical resource).
      if (!opts.transient)
        this.applyIncoming({
          subject,
          resource,
          source: 'http-fetch',
          replaceLoroDocsFromRemote: !!opts.forceOverride,
        });

      const primarySubject = this.normalizeSubject(resource.subject);
      const outer = this.queryBeingApplied;
      this.queryBeingApplied = subject;

      try {
        createdResources.forEach(r => {
          const nested = this.normalizeSubject(r.subject);

          // A nested resource without its Loro history is left out. Stored, or
          // edited, its document would be rebuilt under a peer id of our own,
          // unrelated to the server's. Its own read brings the history.
          if (
            isAtomicIdentifier(nested) &&
            !isCommitSubject(nested) &&
            !r.receivedLoroSnapshot()
          ) {
            return;
          }

          if (nested !== primarySubject) {
            this.applyIncoming({
              subject: r.subject,
              resource: r,
              source: 'http-fetch',
              replaceLoroDocsFromRemote: !!opts.forceOverride,
            });
          }
        });
      } finally {
        this.queryBeingApplied = outer;
      }

      if (opts.transient) return resource as Resource<C>;
    }

    // Resolve HTTP aliases of a DID (`https://host/did:ad:…` → `did:ad:…`)
    // so a fetch by the address-bar URL returns the resource stored under
    // its canonical `@id`.
    return this.resources.get(this.resolveSubject(normalizedSubject))!;
  }

  /**
   * A content-addressed Property names no host, and the own server refuses to
   * look elsewhere for it. When a loaded Class of another host lists it, that
   * host has it. Its ID is a hash of its definition, so any host's answer can
   * be checked. Undefined when no such host answers with a valid definition.
   */
  private async fetchPropertyFromClassHost(
    subject: string,
  ): Promise<Resource | undefined> {
    if (!isPropertySubject(subject)) return undefined;
    const id = canonicalizeScheme(subject);
    const hosts = new Set<string>();

    for (const resource of this.resources.values()) {
      const host = this.foreignHttpOrigin(resource.subject);
      if (!host || hosts.has(host)) continue;

      const listed = [
        core.properties.requires,
        core.properties.recommends,
      ].flatMap(property => {
        const value = resource.get(property);

        return Array.isArray(value) ? value : [];
      });

      if (
        listed.some(
          item => typeof item === 'string' && canonicalizeScheme(item) === id,
        )
      ) {
        hosts.add(host);
      }
    }

    for (const host of hosts) {
      const { resource, cancelled } = await this.client.fetchResourceHTTP(
        `${host}/${id}`,
      );
      if (cancelled || resource.error) continue;

      const [parent, shortname, datatype] = [
        core.properties.parent,
        core.properties.shortname,
        core.properties.datatype,
      ].map(property => String(resource.get(property)));
      if (
        canonicalizeScheme(resource.subject) !== id ||
        !verifyPropertyId(id, parent, shortname, datatype)
      )
        continue;

      this.applyIncoming({ subject: id, resource, source: 'http-fetch' });

      return this.getResolved(id);
    }

    return undefined;
  }

  /** The origin of an http(s) `subject` that the own server does not serve,
   *  or undefined for the own server, DIDs and anything unparseable. */
  private foreignHttpOrigin(subject: string): string | undefined {
    if (!this.getServerUrl() || !/^https?:\/\//.test(subject)) {
      return undefined;
    }

    if (isOwnServerUrl(subject, this.getServerUrl())) return undefined;

    try {
      return new URL(subject).origin;
    } catch {
      return undefined;
    }
  }

  /** Returns the WebSocket for the current Server URL */
  public getDefaultWebSocket(): WSClient | undefined {
    return this.webSockets.get(this.getServerUrl());
  }

  /** Toggle WebSocket debug logging. Persisted in localStorage. */
  public setWebSocketDebug(enabled: boolean): void {
    for (const ws of this.webSockets.values()) {
      ws.debug = enabled;
    }

    if (typeof localStorage !== 'undefined') {
      if (enabled) {
        localStorage.setItem('ws-debug', '1');
      } else {
        localStorage.removeItem('ws-debug');
      }
    }
  }

  private warnedSchemeMismatch = new Set<string>();

  /** Opens a Websocket for some subject URL, or returns the existing one. */
  public getWebSocketForSubject(subject: string): WSClient | undefined {
    // No server, no socket: an `atomic:` or relative subject would be hosted
    // on the Store's server.
    if (!this.serverUrl && !subject.startsWith('http')) return undefined;

    try {
      // DIDs are hosted on the current server, so use server URL for WebSocket
      let origin: string;

      if (isAtomicIdentifier(subject)) {
        origin = new URL(this.serverUrl).origin;
      } else if (subject.startsWith('http')) {
        origin = new URL(subject).origin;
      } else {
        // Relative path - use server URL
        origin = new URL(this.serverUrl).origin;
      }

      const ws = this.webSockets.get(origin);

      if (ws) return ws;

      // The same host under another scheme (`http://` subject, `https://`
      // server) is this server, not a missing one: a proxy-terminated
      // deployment whose server still names itself `http://`. Returning
      // undefined here silently turns off subscriptions and live sync.
      const serverOrigin = this.serverUrl
        ? new URL(this.serverUrl).origin
        : undefined;

      if (
        serverOrigin &&
        origin !== serverOrigin &&
        new URL(origin).host === new URL(serverOrigin).host
      ) {
        if (!this.warnedSchemeMismatch.has(origin)) {
          this.warnedSchemeMismatch.add(origin);
          console.warn(
            `Subject origin ${origin} differs from the server URL ${serverOrigin} only by scheme; using the server's WebSocket. Set ATOMIC_SERVER_URL on the server to its public https URL.`,
          );
        }

        return this.webSockets.get(serverOrigin) ?? this.getDefaultWebSocket();
      }

      return undefined;
    } catch (e) {
      throw new Error(
        `Could not open websocket for subject ${subject}: ${e.message}`,
      );
    }
  }

  // Route choices belong to this identity. Never interpret a document field as a host.
  private readonly driveServers = new Map<string, string>();

  private driveHostKey(drive: string): string | undefined {
    if (
      !this.agent?.subject ||
      this.requireOnlineWrites ||
      this.inMemory ||
      typeof window === 'undefined'
    )
      return;

    return (
      DRIVE_HOST_PREFIX +
      JSON.stringify([this.normalizeSubject(this.agent.subject), drive])
    );
  }

  /** A known host of this drive. An open socket by itself is not evidence. */
  public getKnownDriveServer(drive: string): string | undefined {
    if (!drive || this.isUnhostedDrive(drive)) return undefined;
    const key = this.normalizeSubject(drive);

    return this.companionServer(key) ?? this.rememberedDriveServer(key);
  }

  private rememberedDriveServer(key: string): string | undefined {
    const host = this.driveServers.get(key);
    if (host) return host;
    const storageKey = this.driveHostKey(key);
    if (!storageKey) return;

    try {
      const stored = localStorage.getItem(storageKey);

      if (
        stored &&
        /^https?:\/\//.test(stored) &&
        new URL(stored).origin === stored
      ) {
        this.driveServers.set(key, stored);

        return stored;
      }
    } catch {
      /* Storage is optional. */
    }

    return undefined;
  }

  /** Remember a verified host or an explicit routing choice by the app. Edits
   *  that wait for this drive go there from now on. */
  public setDriveServer(drive: string, serverUrl: string): void {
    if (!drive || !serverUrl) return;
    const key = this.normalizeSubject(drive);
    const remembered = this.rememberedDriveServer(key);
    if (remembered === serverUrl) return;
    const previous = remembered ?? this.outbox.queuedServer(key);
    this.driveServers.set(key, serverUrl);
    const storageKey = this.driveHostKey(key);

    try {
      if (storageKey) localStorage.setItem(storageKey, serverUrl);
    } catch {
      /* Keep the in-memory route when storage is disabled. */
    }

    if (previous && previous !== serverUrl)
      this.moveQueuedEdits(key, serverUrl);
    this.scheduleOutboxDrain();
  }

  private forgetDriveServer(key: string): void {
    this.driveServers.delete(key);
    const storageKey = this.driveHostKey(key);

    try {
      if (storageKey) localStorage.removeItem(storageKey);
    } catch {
      /* Storage is optional. */
    }
  }

  /** `drive` moved to another server: what the previous one refused or lacked
   *  says nothing about this one. */
  private moveQueuedEdits(drive: string, serverUrl: string): void {
    this.outbox.reroute(
      ({ subject }) => this.driveOfSubject(subject) === drive,
      serverUrl,
    );
    this.driveSyncs.delete(drive);
    this._notifiedRefusedDrives.delete(drive);
    this._notifiedMissingParentDrives.delete(drive);
    this._notifiedMissingParentDrives.delete(`item:${drive}`);
    this.emitSyncStatus();
  }

  private driveServerResolver?: DriveServerResolver;

  private companionServer(drive: string): string | undefined {
    if (!this.driveServerResolver) return undefined;

    return this.driveServerResolver(
      drive,
      this.rememberedDriveServer(this.normalizeSubject(drive)),
    );
  }

  /** Resolve a drive to a trusted companion without switching the active drive.
   * Only the host app supplies origins here: resource fields identify a drive,
   * not an endpoint for signed requests. `grants` on the person's own home
   * drive is an exception: `revokeAgent` asks the servers named there. */
  public setDriveServerResolver(resolve?: DriveServerResolver) {
    this.driveServerResolver = resolve;
  }

  /** Returns the base URL of the companion server for this drive. */
  public getServerUrl(drive?: string): string {
    return (
      (drive &&
        (this.creatingOn.get(this.normalizeSubject(drive)) ??
          this.companionServer(drive))) ||
      this.serverUrl
    );
  }

  public serverForSubject(subject: string): string {
    if (!this.driveServerResolver && !this.creatingOn.size)
      return this.serverUrl;

    return this.getServerUrl(this.driveOfSubject(subject));
  }

  /** The server a read of `subject` in `drive` goes to, and is signed for: the
   * one this store keeps for the drive. Without it a request to that server
   * counts as foreign and goes out unsigned, and a query answers unsigned
   * requests with an empty list. A URL on another host is not signed for it. */
  private serverForDriveRead(subject: string, drive: string): string {
    const route = this.routeOf(drive);

    return route.at === 'server' &&
      (!/^https?:/.test(subject) ||
        new URL(subject).origin === new URL(route.url).origin)
      ? route.url
      : this.getServerUrl(drive);
  }

  // During an explicit transfer, only matching signed writes already in
  // the queue may drain. Ordinary live traffic stays local until verified.
  private readonly transferring = new WeakMap<OutboxEntry, WSClient>();

  /** Whether `entry` is on its way to a new server through {@link
   *  syncDriveToServerAndVerify}, over the socket that was open when it began. */
  private isTransferring(entry: OutboxEntry): boolean {
    const ws = this.transferring.get(entry);

    return (
      !!ws &&
      ws === this.getDefaultWebSocket() &&
      ws.readyState === WebSocket.OPEN &&
      !this.commitTransport
    );
  }

  /**
   * Where the edits of `drive` go: nowhere (this device keeps them), to a
   * server, or not known yet. The drive decides, now, not when an edit was
   * queued. With `entry`, only what that edit itself recorded can stand in for
   * a drive without a known server; otherwise any queued edit of the drive can.
   */
  public routeOf(drive: string, entry?: OutboxEntry): DriveRoute {
    if (this.isUnhostedDrive(drive)) return { at: 'local' };
    const url =
      this.getKnownDriveServer(drive) ??
      (entry
        ? entry.queuedFor
        : this.outbox.queuedServer(this.normalizeSubject(drive)));

    return url ? { at: 'server', url } : { at: 'unknown' };
  }

  /** Whether `drive` belongs to a server other than the one in use. */
  private livesElsewhere(drive: string): boolean {
    const route = this.routeOf(drive);

    return route.at === 'server' && route.url !== this.serverUrl;
  }

  /** The route of a queued edit that cannot be sent now, or undefined when
   *  nothing but the connection or the queue itself holds it up. */
  public heldRoute(subject: string): DriveRoute | undefined {
    // Never sent: the drain only removes these.
    if (subject.startsWith('_new:')) return undefined;
    const entry = this.outbox.getEntry(subject);
    if (entry && this.isTransferring(entry)) return undefined;
    if (this.isUnhostedSubject(subject)) return { at: 'local' };
    const route = this.routeOf(this.driveOfSubject(subject), entry);

    if (route.at === 'unknown')
      // The selected server alone cannot authorize a write from an older build.
      return entry && this.hasServer && !this.commitTransport
        ? route
        : undefined;

    return route.at === 'server' && route.url === this.serverForSubject(subject)
      ? undefined
      : route;
  }

  /**
   * Who signed `subject`'s history: the verified signer per Loro change
   * token, from the signed envelopes the connected server kept
   * (`GET /history-attribution`, read-gated) merged with those this client
   * applied itself (ClientDb). Null when neither has anything. Never
   * guesses: a version whose token no envelope carries stays unattributed.
   */
  public async getHistoryAttribution(
    subject: string,
  ): Promise<HistoryAttribution | null> {
    const [remote, local] = await Promise.all([
      this.fetchHistoryAttributionFromServer(subject),
      this.getClientDb()?.historyAttribution(subject) ?? Promise.resolve(null),
    ]);

    return mergeHistoryAttributions(remote, local);
  }

  private async fetchHistoryAttributionFromServer(
    subject: string,
  ): Promise<HistoryAttribution | null> {
    // A drive that stays on this device has no history on the server.
    if (!this.serverUrl || this.noServer || this.readsSubjectLocally(subject))
      return null;

    try {
      const url = new URL('/history-attribution', this.serverUrl);
      url.searchParams.set('subject', subject);
      const agent = this.getAgent();
      // Sign the URL being fetched: the server rebuilds the signed message
      // from the request it received, query string included.
      const headers = agent
        ? await signRequest(url.toString(), agent, {
            Accept: 'application/json',
          })
        : { Accept: 'application/json' };
      const res = await fetch(url.toString(), { headers });

      if (!res.ok) return null;

      return parseHistoryAttribution(await res.json());
    } catch {
      return null;
    }
  }

  /**
   * Returns the Currently set Agent, returns null if there is none. Make sure
   * to first run `store.setAgent()`.
   */
  public getAgent(): Agent | undefined {
    return this.agent ?? undefined;
  }

  /** Agents whose own Agent resource this store signs with their key, by key. */
  private ownResourceSigners = new Map<string, Agent>();

  /**
   * Sign `agent`'s own Agent resource with `agent`'s key until the returned
   * function is called, without switching the store's current agent.
   *
   * The server accepts an Agent resource only from the key it names, so a
   * person who issues a key (an app's identity) publishes its profile as that
   * key. Only that one subject is affected; everything else, including the
   * grants on other resources, is still signed by the current agent. Held in
   * memory only.
   */
  public signOwnResourceAs(agent: Agent): () => void {
    if (!agent.subject) throw new Error('The agent has no subject');

    const key = agentKeyOf(agent.subject);
    this.ownResourceSigners.set(key, agent);

    return () => {
      if (this.ownResourceSigners.get(key) === agent) {
        this.ownResourceSigners.delete(key);
      }
    };
  }

  /**
   * The agent that signs commits for `subject`: the agent itself for an
   * Agent resource registered with `signOwnResourceAs`, otherwise the current
   * agent.
   */
  public signerFor(subject: string): Agent | undefined {
    if (this.ownResourceSigners.size > 0 && isAgentSubject(subject)) {
      const own = this.ownResourceSigners.get(agentKeyOf(subject));

      if (own) return own;
    }

    return this.getAgent();
  }

  /**
   * Gets a resource by URL. Fetches and parses it if it's not available in the
   * store. Instantly returns an empty loading resource, while the fetching is
   * done in the background . If the subject is undefined, an empty non-saved
   * resource will be returned.
   */
  public getResourceLoading<C extends OptionalClass = UnknownClass>(
    subjectRaw: string = unknownSubject,
    opts: FetchOpts = {},
  ): Resource<C> {
    // Guard before normalization: 'unknown-subject' would otherwise be
    // resolved to `{serverUrl}/unknown-subject` and trigger a real fetch.
    //
    // The instance MUST be cached in `this.resources` — `useResource`
    // wraps `getResourceSnapshot`, whose identity check is
    // `snap.resource !== r.__internalObject`. Allocating a fresh
    // Resource on every call flips that identity each tick, the
    // snapshot tuple turns over, `useSyncExternalStore` reports a new
    // value, React re-renders, we loop. That's the "Too many
    // re-renders / getSnapshot should be cached" infinite render hang
    // any caller that passes `undefined` (e.g. `useResource(drive)`
    // before the drive setting hydrates) used to trigger.
    // The empty string is the same class of non-subject: `useResource(x ?? '')`
    // and `useResource(drive)` before the drive setting hydrates both land
    // here, and `normalizeSubject('')` resolves them to the server's root —
    // a URL that holds no resource on a DID drive, so every such render fired
    // a fetch that 404s and logs two console errors.
    if (
      subjectRaw === unknownSubject ||
      subjectRaw === null ||
      subjectRaw === ''
    ) {
      let resource = this.resources.get(unknownSubject) as
        | Resource<C>
        | undefined;

      if (!resource) {
        resource = new Resource<C>(unknownSubject, opts.newResource);
        resource.setStore(this);
        this.resources.set(unknownSubject, resource);
      }

      return resource;
    }

    const normalized = this.normalizeSubject(subjectRaw);
    // Commit DIDs identify the commit resource directly — they must never
    // resolve through the alias map. Without this guard, an alias added by
    // a prior fetch (e.g. `did:ad:commit:<sig>` accidentally aliased to the
    // committed-to subject during signing/hydration) sends the user to the
    // resource the commit edits instead of the commit itself.
    const resolved = isCommitSubject(normalized)
      ? normalized
      : (this.aliases.get(normalized) ?? normalized);
    const isNew = !!opts.newResource || isTemporarySubject(normalized);

    let resource = this.resources.get(resolved);

    if (!resource) {
      resource = new Resource<C>(normalized, isNew);

      // A view still holding a destroyed subject (a row a stale query answer
      // put back, a link in a page that has not re-rendered yet) asks for it
      // here. Answer from what the store already knows instead of fetching:
      // the request can only 404, and the round-trip is what turned a row
      // that should have gone away into a "Resource with error" that stays.
      // A mangled legacy subject can never resolve either; asking only toasts a 404.
      const unresolvable = isMangledLegacySubject(normalized);

      if (!isNew && (unresolvable || this.isDestroyed(normalized))) {
        resource.loading = false;
        resource.setError(
          new AtomicError(
            `Resource ${normalized} ${unresolvable ? 'is not a valid subject' : 'was destroyed'}`,
            ErrorType.NotFound,
          ),
        );
        this.addResource(resource, { alias: normalized });

        return resource;
      }

      if (!isNew) resource.loading = true;
      this.addResource(resource, { alias: normalized });
      if (!isNew)
        this.fetchResourceWithLocalFallback(normalized, opts).catch(
          () => undefined,
        );

      return resource;
    }

    if (
      this.clientDb?.isInitialized &&
      this._withoutLoroHistory.get(resolved) === 'projection'
    ) {
      void this.reads.local(resolved).catch(() => undefined);
    }

    if (
      !opts.allowIncomplete &&
      resource.loading === false &&
      !resource.error &&
      // Unlike `fetchResourceWithLocalFallback`, this recheck used to have no
      // unhosted guard: an unhosted resource that (for whatever reason)
      // carries a stale `incomplete` propval would get re-fetched from a
      // server it can never reach, on every render that omits
      // `allowIncomplete` — a guaranteed, silent failure.
      !(opts.drive && this.isUnhostedDrive(opts.drive)) &&
      !this.isUnhostedSubject(resolved)
    ) {
      // In many cases, a user will always need a complete resource.
      // This checks if the resource is incomplete and fetches it if it is.
      if (resource.get(core.properties.incomplete)) {
        resource.loading = true;
        this.addResource(resource);

        // An Agent DID is the one subject whose full state we can expect to
        // already have on this device: it's our own identity, or someone we
        // have seen. Ask the local database first — `fetchResourceWithLocalFallback`
        // only reaches for the server when the local copy is missing or is
        // itself an unrenderable stub. Going straight to the server made
        // showing your own name and avatar depend on a reachable server,
        // which is how an unreachable one turned `/app/show?subject=<your DID>`
        // into "Error loading resource" while `/app/agent` rendered you fine.
        if (isAgentSubject(resolved)) {
          this.fetchResourceWithLocalFallback(resolved, opts).catch(
            () => undefined,
          );
        } else {
          this.fetchResourceFromServer(resolved, opts).catch(error => {
            if (!(error instanceof RequestCancelledError)) {
              this.failResource(resolved, error);
            }
          });
        }
      }
    }

    return resource;
  }

  /** Read in order, preserving duplicates. Reuse cached resources and
   * pending GETs, then query the local database and batch remaining socket
   * reads. A missing subject carries its own error, like `getResource`. */
  public async getResources<C extends OptionalClass = UnknownClass>(
    subjects: string[],
  ): Promise<Resource<C>[]> {
    const close = perfSpan('store.getResources', { count: subjects.length });
    const pending = new Map<string, Promise<Resource>>();
    const batch = this.reads.list();
    const misses: string[] = [];

    for (const subject of new Set(subjects)) {
      const found = this.getResolved(subject);
      const cached =
        found && (found.isReady() || found.error)
          ? Promise.resolve(found)
          : batch.pending(subject);

      if (cached) pending.set(subject, cached);
      else misses.push(subject);
    }

    const serverFirst = misses.some(s => this.serverAnswersFirst(s));

    const hits = Promise.all(
      misses.map(subject =>
        this.serverAnswersFirst(subject)
          ? undefined
          : this.reads.local(this.resolveSubject(subject)),
      ),
    ).then(async found => {
      // One GET_MANY rather than an HTTP request for each.
      if (serverFirst && misses.length > 1) {
        await this.waitForServerConnected(3000);
      }

      return found;
    });

    const resolveMiss = async (subject: string, index: number) => {
      const hit = (await hits)[index];
      const resolved = this.resolveSubject(subject);
      const local = this.resources.get(resolved);

      if (hit && local?.isReady()) return local;

      // Check hosting after hydration, when a resource's drive is known.
      const ws =
        supportsWebSockets() &&
        !isTemporarySubject(resolved) &&
        !this.isUnhostedSubject(resolved)
          ? this.getWebSocketForSubject(resolved)
          : undefined;

      return ws && ws.readyState === WebSocket.OPEN && !ws.receivingPull
        ? batch.fetch(ws, subject)
        : this.getResource(subject);
    };

    // Observe rejections of running GETs even while the worker is busy.
    misses.forEach((subject, index) => {
      pending.set(subject, resolveMiss(subject, index));
    });

    const results = await Promise.all(
      subjects.map(subject => pending.get(subject)!),
    );
    close({ misses: misses.length });

    return results as Resource<C>[];
  }

  /**
   * Gets a resource by URL, waiting until it is loaded. The read policy is the
   * one `useResource` follows (`getResourceLoading`): memory, then the
   * embedded database, then the server. A subject that cannot be loaded
   * resolves to a resource carrying `error` rather than throwing.
   */
  public async getResource<C extends OptionalClass = UnknownClass>(
    subjectRaw: string,
  ): Promise<Resource<C>> {
    const normalized = this.normalizeSubject(subjectRaw);
    const resolved = this.resolveSubject(subjectRaw);
    let found = this.resources.get(resolved) as Resource<C> | undefined;

    if (!found) {
      // Temporary subjects are never fetched; `getResourceLoading` knows.
      // Neither is the empty string, which normalization would otherwise turn
      // into the server's root.
      if (subjectRaw === '' || isTemporarySubject(normalized)) {
        return this.getResourceLoading<C>(subjectRaw);
      }

      found = new Resource<C>(normalized);
      found.loading = true;
      this.addResource(found, { alias: normalized });
      // Awaited here so a cancelled fetch rejects instead of hanging.
      await this.fetchResourceWithLocalFallback(normalized);
      found =
        (this.resources.get(resolved) as Resource<C> | undefined) ?? found;
    }

    if (
      this.clientDb?.isInitialized &&
      this._withoutLoroHistory.get(resolved) === 'projection'
    ) {
      await this.reads.local(resolved);
    }

    if (found.isReady() || found.error) {
      return found;
    }

    /** For this reader only, like the timeout below. */
    const failed = (message: string, type: ErrorType) => {
      const failure = new Resource<C>(resolved);
      failure.setStore(this);
      failure.setError(new AtomicError(message, type));

      return failure;
    };

    const deleted = () =>
      failed('This resource was deleted.', ErrorType.NotFound);

    if (this.isDestroyed(resolved)) return deleted();

    // Someone else is loading it, or recovery of missing history is still in
    // flight: wait for the resource to settle.
    const resource = await new Promise<Resource<C>>((resolve, reject) => {
      const defaultTimeout = 10000;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const stop = () => {
        clearTimeout(timer);
        this.unsubscribe(subjectRaw, cb);
        stopRemoved();
      };

      const cb: ResourceCallback<C> = res => {
        // Snapshot notifications can precede hydration. Keep waiting for
        // data, but let terminal errors reach the caller.
        const retired =
          res.loading && res === found && this.getResolved(subjectRaw) !== res;
        if (res.loading && !res.error && !retired) return;
        stop();
        if (retired) reject(new RetiredReadError('Resource read interrupted'));
        else resolve(res);
      };

      this.subscribe(subjectRaw, cb);

      // Nothing is loaded for a resource that is deleted meanwhile.
      const stopRemoved = this.on(StoreEvents.ResourceRemoved, removed => {
        if (this.resolveSubject(removed) !== resolved) return;
        if (!this.isDestroyed(resolved)) return;
        stop();
        resolve(deleted());
      });

      timer = setTimeout(() => {
        stop();
        // Only this reader ran out of time. The shared request can still
        // succeed, so never put this error on the live resource.
        resolve(
          failed(
            'Timed out waiting for the resource to load.',
            ErrorType.Transport,
          ),
        );
      }, defaultTimeout);
    });

    // Follow live changes so a later read is not stale. Commits are
    // immutable, so they need no subscription.
    if (!resource.error && !resource.hasClasses(commits.classes.commit)) {
      this.subscribeWebSocket(resource.subject);
    }

    return resource;
  }

  /**
   * Read from memory or the local database, without contacting a server.
   * Use with queryLocalDb so a locally indexed identity is resolved against
   * the same authority, even while online or before its commits have synced.
   * Missing/unavailable local state is an error, never permission to recreate it.
   */
  public async getLocalResource(subjectRaw: string): Promise<Resource> {
    const subject = this.resolveSubject(subjectRaw);
    const cached = this.resources.get(subject);
    if (cached?.isReady()) return cached;

    const found = await this.reads.local(subject);
    const resource = this.resources.get(subject);
    if (found && resource?.isReady()) return resource;

    throw new Error(
      found === undefined
        ? 'Local resource database is unavailable'
        : `Resource ${subjectRaw} is not available locally`,
    );
  }

  /**
   * Store an app's ontology bundle (Ontology, Classes and Properties at fixed
   * `https://` subjects) in this store as if it had been fetched: no network
   * request and no commit, so it works offline and nothing syncs. Idempotent;
   * refuses a bundle that changes what an already stored term means.
   * See {@link installOntologyBundle}.
   */
  public installOntology(bundle: unknown): Promise<InstallOntologyReport> {
    return installOntologyBundle(this, bundle);
  }

  /** Gets a property by URL. */
  public async getProperty(subject: string): Promise<Property> {
    // A definition on another drive may be unreachable. Prefer a full local
    // Property when present, then its verified sync identity, before fetching.
    let resource = this.resources.get(this.resolveSubject(subject));

    if (
      !resource?.isReady() &&
      isPropertySubject(subject) &&
      this.clientDb?.cachedPropertyIdentity
    ) {
      const identity = await this.clientDb
        .cachedPropertyIdentity(subject)
        .catch(() => null);

      if (identity) {
        resource = await this.getLocalResource(subject).catch(() => undefined);

        if (!resource?.isReady()) {
          return {
            subject,
            datatype: datatypeFromUrl(identity.datatype),
            shortname: identity.shortname,
            description: '',
          };
        }
      }
    }

    resource = await this.getResource(subject);

    if (resource === undefined) {
      throw Error(`Property ${subject} is not found`);
    }

    if (resource.error) {
      throw Error(`Property ${subject} cannot be loaded: ${resource.error}`);
    }

    const datatypeUrl = resource.get(core.properties.datatype);

    if (datatypeUrl === undefined) {
      throw Error(
        `Property ${subject} has no datatype: ${resource.debugValueSummary()}`,
      );
    }

    const shortname = resource.get(core.properties.shortname);

    if (shortname === undefined) {
      throw Error(
        `Property ${subject} has no shortname: ${resource.debugValueSummary()}`,
      );
    }

    const description = resource.get(core.properties.description);

    if (description === undefined) {
      throw Error(
        `Property ${subject} has no description: ${resource.debugValueSummary()}`,
      );
    }

    const classTypeURL = resource.get(core.properties.classtype)?.toString();

    const propery: Property = {
      subject,
      classType: classTypeURL,
      shortname: shortname.toString(),
      description: description.toString(),
      datatype: datatypeFromUrl(datatypeUrl.toString()),
      allowsOnly: resource.get(core.properties.allowsOnly),
    };

    return propery;
  }

  /** Drives whose "not enrolled" refusal was already reported this session. */
  private _notifiedRefusedDrives = new Set<string>();

  /** Drives reported as missing on the server, or (as `item:<drive>`) as
   *  having an item the server does not have. */
  private _notifiedMissingParentDrives = new Set<string>();
  /** Resources already reported as refused for lack of rights, once each. */
  private _notifiedNoRightSubjects = new Set<string>();

  private refusedDriveHandler: RefusedDriveHandler | undefined;

  /** One attempt per drive, so a failing drive is not looked up again by
   *  every entry that fails for it. A `true` result and an attempt in flight
   *  stay for the session; a `false` ("could not find out", often because the
   *  portal session or drive is not ready yet) expires after
   *  {@link REFUSED_DRIVE_RETRY_MS}, so a later refusal asks again. */
  private _refusedDriveAttempts = new Map<
    string,
    { promise: Promise<boolean | 'pending'>; resolvedFalseAt?: number }
  >();

  /**
   * Register how the app resolves a drive the server refuses as "not
   * enrolled" ({@link RefusedDriveHandler}). Without one, or when it does not
   * resolve the drive, the person is told as before. Returns a function that
   * removes the handler.
   */
  public setRefusedDriveHandler(
    handler: RefusedDriveHandler | undefined,
  ): () => void {
    this.refusedDriveHandler = handler;

    return () => {
      if (this.refusedDriveHandler === handler) {
        this.refusedDriveHandler = undefined;
      }
    };
  }

  /** The drive a "not enrolled" refusal names, if `message` is one. The
   *  refusal names the drive it refuses; that is the same for every resource
   *  in it, where a resource's own drive may not be known yet. A server in
   *  owner mode never names one: then it is the drive of the refused
   *  `subject`, when one is given. */
  private refusedDriveOf(
    message: string,
    code?: number,
    subject?: string,
  ): string | undefined {
    if (!isNotEnrolledRefusal(message, code)) return undefined;

    const named = /Drive (\S+) is not enrolled/.exec(message)?.[1];
    // A managed node's refusal names the drive; one that does not is not
    // guessed at.
    if (named || message.includes('is not enrolled')) return named;

    return subject ? this.driveOfSubject(subject) : undefined;
  }

  /** Ask the registered handler about a refused drive, once per drive. A
   *  handler that throws counts as not resolved. */
  private healRefusedDrive(
    drive: string,
    message: string,
  ): Promise<boolean | 'pending'> {
    const key = this.normalizeSubject(drive);
    const existing = this._refusedDriveAttempts.get(key);

    if (
      existing &&
      (existing.resolvedFalseAt === undefined ||
        Date.now() - existing.resolvedFalseAt < REFUSED_DRIVE_RETRY_MS)
    ) {
      return existing.promise;
    }

    const handler = this.refusedDriveHandler;
    const entry: {
      promise: Promise<boolean | 'pending'>;
      resolvedFalseAt?: number;
    } = {
      promise: Promise.resolve(false),
    };
    entry.promise = (async () => {
      let healed: boolean | 'pending' = false;

      try {
        const answer = await handler?.(drive, message);
        healed = answer === 'pending' ? 'pending' : !!answer;
      } catch (e) {
        console.warn('[Store] refused drive handler failed:', e);
      }

      if (!healed) entry.resolvedFalseAt = Date.now();

      return healed;
    })();
    this._refusedDriveAttempts.set(key, entry);

    return entry.promise;
  }

  /** What the person is told when the app leaves a refused drive alone,
   *  kept for a drive the handler is still deciding about. */
  private _pendingRefusalActs = new Map<string, () => void>();

  /**
   * Ask the app about a refused drive, then run `act` (the report) only when
   * it leaves the drive alone. While the app is still deciding (`'pending'`)
   * nothing is reported; {@link refusedDriveUnresolved} runs `act` if the app
   * gives up.
   */
  private settleRefusedDrive(
    drive: string,
    message: string,
    act: () => void,
  ): void {
    void this.healRefusedDrive(drive, message)
      .then(healed => {
        if (healed === 'pending') {
          this._pendingRefusalActs.set(this.normalizeSubject(drive), act);
        } else if (!healed) {
          act();
        }
      })
      .catch(e => console.warn('[Store] could not report refusal:', e));
  }

  /** The app decided it cannot move a refused drive it earlier answered
   *  `'pending'` for: report it now, once. */
  public refusedDriveUnresolved(drive: string): void {
    const key = this.normalizeSubject(drive);
    const act = this._pendingRefusalActs.get(key);
    this._pendingRefusalActs.delete(key);
    act?.();
  }

  /** Whether `error` is a "not enrolled" refusal the app resolves for the
   *  person, so a save that hit it is queued, not failed. */
  public isRefusalHandledByApp(error: unknown): boolean {
    return !!this.refusedDriveHandler && isNotEnrolledError(error);
  }

  /** A drive as the person knows it: its name, else a short form. */
  private driveLabel(drive: string): string {
    const name = this.resources
      .get(this.normalizeSubject(drive))
      ?.get(core.properties.name);

    return typeof name === 'string' && name.trim()
      ? `"${name.trim()}"`
      : `${drive.slice(0, 12)}…`;
  }

  /** A resource by its name, or undefined when it has none here. */
  private quotedTitle(subject: string): string | undefined {
    const local = this.resources.get(this.normalizeSubject(subject));

    return local && local.title !== local.subject
      ? `"${local.title}"`
      : undefined;
  }

  /** " from 15 Oct" for an outbox entry queued over an hour ago, else "". */
  private oldEntryDate(enqueuedAt?: number): string {
    if (enqueuedAt === undefined || Date.now() - enqueuedAt < 60 * 60 * 1000) {
      return '';
    }

    const date = new Date(enqueuedAt);
    const sameYear = date.getFullYear() === new Date().getFullYear();

    return ` from ${new Intl.DateTimeFormat(undefined, {
      day: 'numeric',
      month: 'short',
      ...(sameYear ? {} : { year: 'numeric' }),
    }).format(date)}`;
  }

  /**
   * Tell the person a write stopped syncing. The entry stays queued and
   * visible, and a fresh edit re-arms it.
   *
   * A node refusing a whole drive as "not enrolled" is one condition, not one
   * per resource: every create and every comment in that drive is refused the
   * same way, and a toast for each buried the person under errors that name
   * resources they never see. Say it once per drive, in terms of the drive,
   * and say what happens to their edits.
   */
  private notifyBlockedSync(
    subject: string,
    message: string,
    alreadyAnnounced = false,
    code?: number,
    enqueuedAt?: number,
    serverLacks = false,
  ): boolean {
    // A write queued more than an hour ago is not what the person is doing
    // now; say when it was made so they do not blame their current edit.
    const from = this.oldEntryDate(enqueuedAt);

    if (isNotEnrolledRefusal(message, code)) {
      const named = this.refusedDriveOf(message, code, subject);
      const drive = named ?? subject;

      if (this._notifiedRefusedDrives.has(drive)) {
        // Already reported, but a lookup that found nothing may be retried
        // (healRefusedDrive decides); a drive it resolves stops refusing.
        if (named && this.refusedDriveHandler) {
          void this.healRefusedDrive(named, message).catch(e =>
            console.warn('[Store] could not retry refused drive:', e),
          );
        }

        return false;
      }

      this._notifiedRefusedDrives.add(drive);

      const toast = () =>
        this.notifyError(
          new Error(
            `This server does not host this drive (${this.driveLabel(drive)}). ` +
              `Your changes are kept on this device and are not being sent. ` +
              `Ask the server's operator to enrol the drive, or turn on ` +
              `browser-only sync for it in the sync settings.`,
          ),
        );

      // The app may resolve the drive first (it moves to browser-only); only
      // a drive it leaves alone is reported.
      if (named && this.refusedDriveHandler) {
        this.settleRefusedDrive(named, message, toast);

        return false;
      }

      toast();

      return false;
    }

    const missingParent = isMissingParentRefusal(message, code);

    if (serverLacks || missingParent) {
      // Every write under a workspace the server does not hold is refused the
      // same way, and each one used to toast on every page load. Say it once
      // per workspace, in terms of the workspace, and say what to do. Returns
      // true also when a sibling said it, so this entry stays quiet after a
      // reload.
      const item = this.normalizeSubject(subject);
      const drive = this.driveOf(item);
      const driveMissing = missingParent || drive === item;
      const key = driveMissing ? drive : `item:${drive}`;
      const announced = this._notifiedMissingParentDrives;
      const known = announced.has(drive) || announced.has(key);
      announced.add(key);

      if (alreadyAnnounced || known) return true;

      if (!driveMissing) {
        // Said once per drive, so worded for every item in it.
        this.notifyError(
          new Error(
            `Some items in this drive could not be sent: the server does ` +
              `not have them. The changes are kept on this device. You can ` +
              `discard them on the Sync page.`,
          ),
        );

        return true;
      }

      this.notifyError(
        new Error(
          `Some changes could not be sent: the server does not have the ` +
            `drive they belong to (${drive.slice(0, 40)}…). They are ` +
            `kept on this device and are not being retried. Once the drive ` +
            `is back on the server, syncing it sends them; if it is gone, ` +
            `discard them on the Sync page.`,
        ),
      );

      return true;
    }

    if (refusalCode(message, code) === ErrorCode.UNAUTHORIZED_WRITE) {
      // Say what happened in the person's terms: which item, what they may
      // not do, that their work is safe, and what resolves it.
      if (alreadyAnnounced || this._notifiedNoRightSubjects.has(subject)) {
        return false;
      }

      this._notifiedNoRightSubjects.add(subject);

      const what = `${this.quotedTitle(subject) ?? 'a change'}${from}`;
      // Only the wording differs: a create (`append`) or an edit (`write`).
      const action = message.includes('/properties/append right')
        ? 'add this here'
        : 'edit this';

      this.notifyError(
        new OutboxPermissionError(
          this.driveOfSubject(subject) ?? subject,
          `You are not allowed to ${action}, so ${what} was not synced. ` +
            `It is kept on this device. Ask the owner of the drive for ` +
            `access, or move it somewhere you can edit. Review it on the ` +
            `Sync page, where you can discard it.`,
        ),
      );

      return true;
    }

    if (alreadyAnnounced) return false;

    const title = this.quotedTitle(subject);

    this.notifyError(
      new Error(
        message.includes('(HTTP 413)')
          ? `${title ?? 'A file'}${from} is too large for this server. ` +
              `It stays on this device. Remove it or add a smaller version.`
          : `${title ?? 'A change'}${from} could not be sent to the server. ` +
              `It stays on this device. The Sync page shows what you can do.`,
      ),
    );

    return true;
  }

  /**
   * This is called when Errors occur in some of the library functions.
   */
  public notifyError(e: unknown): void {
    // A queued save is pending, not failed; the save status UI shows it.
    if (e instanceof SaveQueuedError) return;

    const error = asError(e);

    if (this.eventManager.hasSubscriptions(StoreEvents.Error)) {
      this.eventManager.emit(StoreEvents.Error, error);
    } else {
      throw error;
    }
  }

  /** Like {@link notifyError}, but only the first time for this key. */
  public notifyErrorOnce(key: string, e: unknown): void {
    if (this._notifiedErrorKeys.has(key)) return;

    this._notifiedErrorKeys.add(key);
    this.notifyError(e);
  }

  /** Lets {@link notifyErrorOnce} report this key again. */
  public clearNotifiedError(key: string): void {
    this._notifiedErrorKeys.delete(key);
  }

  private _notifiedErrorKeys = new Set<string>();

  /**
   * Whether the Store has an active WebSocket connection to the server.
   * Use this to decide whether to attempt server operations or store locally.
   */
  public get serverConnected(): boolean {
    return this._serverConnected;
  }

  /**
   * Whether a signed commit can be delivered right now: to the server, or to
   * the {@link setCommitTransport commit transport}. The WRITE side asks
   * this (save, destroy, the outbox drain); reads and live subscriptions keep
   * asking {@link serverConnected}, so a transport never makes the store
   * fetch from a server it does not have.
   */
  public get canCommit(): boolean {
    return this._serverConnected || this.commitTransport !== undefined;
  }

  /** A different drive's socket cannot tell us whether this node accepts HTTP. */
  public canCommitSubject(subject: string): boolean {
    return (
      !this.heldRoute(subject) &&
      (this.canCommit ||
        ((this.requireOnlineWrites || this.creatingOn.size > 0) &&
          this.serverForSubject(subject) !== this.serverUrl))
    );
  }

  /**
   * Whether an edit that a native shell cannot send now can wait on this
   * device ({@link StoreOpts.requireOnlineWrites}): it needs a client database.
   * That may still be opening: the write waits for it, and rejects when it
   * fails. False as well when the account changed while waiting.
   *
   * @internal
   */
  public async canQueueOffline(): Promise<boolean> {
    const agent = this.agent;
    await this.waitForClientDb(10_000);
    const db = this.clientDb;

    return (
      agent === this.agent &&
      db?.supportsDurablePersistence === true &&
      db.openState !== 'unavailable' &&
      isOutboxDatabase(db)
    );
  }

  /**
   * Send every commit to `transport` instead of a server. For a page whose
   * store lives in a host app: the page runs `connect: false`, so without a
   * transport its edits would only ever reach the offline path (snapshot and
   * outbox rows in the local database), which such a host does not keep.
   * With one, saving works as when online: the outbox drains, each commit is
   * signed here and handed over, and `save()` resolves once the host has it.
   */
  public setCommitTransport(transport: CommitTransport | undefined): void {
    this.commitTransport = transport;
    this.emitSyncStatus();
    this.scheduleOutboxDrain();
  }

  /** Called by WebSocket client when connection state changes. */
  public setServerConnected(connected: boolean, error?: string): void {
    const nextError = connected ? undefined : error;

    if (
      this._serverConnected === connected &&
      this._serverConnectionError === nextError
    ) {
      return;
    }

    this._serverConnected = connected;
    this._serverConnectionError = nextError;

    if (connected) {
      // Listeners may retry HTTP reads immediately on ConnectionChanged,
      // before the outbox drain and the automatic resource refetch.
      if (this.serverUrl) noteOriginReachable(this.serverUrl);
      this.collectionPagesAnsweredByServer.clear();
    }

    if (!connected) {
      this.cancelActiveDriveSyncs();
    }

    console.info(`[Store] Server ${connected ? 'connected' : 'disconnected'}`);

    if (connected) void this.publishAgentProfile();
    this.eventManager.emit(StoreEvents.ConnectionChanged, connected);
    this.emitSyncStatus();

    // Reconnect orchestration (auth → drain → VVSync → refetch) lives in
    // `WSClient.handleOpen`. Firing `syncDirtyResources` and
    // `refetchOfflineErroredResources` here would re-do the drain (the
    // outbox guard absorbs it) and race the refetch with the WS handshake.
    // Letting handleOpen own the sequence keeps one chain to reason about.
  }

  /**
   * Look at a resource again the way a first look does: the local database
   * first, the server only if that has nothing.
   *
   * For a cached failure the store has since been given the answer to. A
   * vault restore writes a drive straight into the local database; the copy
   * in memory is still the fetch that sent the user to the restore offer — a
   * 401 from before they signed in, or "not available locally". Asking the
   * server (`fetchResourceFromServer`) is the wrong repair: on an origin
   * without a node it asks the origin and gets `index.html` back, and the
   * user's own workspace opens as "Could not parse JSON".
   */
  public async reloadResource(subject: string): Promise<void> {
    const resolved = this.resolveSubject(subject);
    const resource = this.resources.get(resolved);

    if (resource) {
      resource.error = undefined;
      resource.loading = true;
      this.notify(resource);
    }

    await this.fetchResourceWithLocalFallback(resolved).catch(e => {
      if (!(e instanceof RequestCancelledError)) throw e;
    });
  }

  /**
   * When coming back online, re-fetch resources whose state was affected by
   * being offline:
   *   - errored because we couldn't reach the server (the offline fallback's
   *     own marker, or a fetch that threw), or
   *   - still stuck in `loading=true` (fetch started but never completed,
   *     e.g. because the server went down mid-flight).
   *
   * The transport check used to be `message.startsWith('Offline:')`, which
   * matched only the marker this file writes. A fetch that threw against an
   * unreachable server produced a raw `TypeError` ("NetworkError when
   * attempting to fetch resource") — the far more common way to get here —
   * and no reconnect ever retried it, so the resource stayed errored until
   * the user reloaded the page.
   *
   * Skips resources with pending commits — those are still in the outbox or
   * mid-drain; pulling a fresh server copy while a push is in flight races
   * the SYNC_PUSH echo and shows the user the pre-edit state until the echo
   * lands.
   *
   * Called from `WSClient.handleOpen` AFTER the outbox drain completes.
   */
  public refetchOfflineErroredResources(): void {
    for (const [subject, resource] of this.resources.entries()) {
      if (resource.hasPendingCommits) continue;
      const erroredOffline = isTransportError(resource.error);
      const stuckLoading = resource.loading && !resource.new;
      if (!erroredOffline && !stuckLoading) continue;
      // Reconnecting our own server does not bring back a loopback subject
      // of another machine, nor a foreign origin that already failed.
      if (this.isUnreachableLoopback(subject)) continue;

      if (
        erroredOffline &&
        this.foreignHttpOrigin(subject) &&
        !isEmbeddedVocabulary(subject)
      ) {
        continue;
      }

      resource.error = undefined;
      resource.loading = true;
      this.notify(resource);
      // Local first, like any other read. The first socket of a page load
      // opens while local reads are still running, so "stuck" can mean
      // "about to be answered here". Asking the server directly put its
      // "not found" over resources of an unhosted drive that had just loaded.
      this.fetchResourceWithLocalFallback(subject).catch(() => undefined);
    }
  }

  private saveStatus = new SaveStatusCoordinator({
    getOutboxEntry: subject => this.outbox.getEntry(subject),
    isConnected: () => this.canCommit,
    changePending: () => this.emitSyncStatus(),
    subscribeSync: callback => this.on(StoreEvents.SyncStatusChanged, callback),
    onError: error => this.notifyError(error),
  });

  /** @internal Called at save boundaries, after updating Resource.isSaving. */
  public trackSave(resource: Resource): void {
    this.saveStatus.trackSave(resource);
  }

  /** One owner per debounce slot. Resource identity survives genesis renaming. */
  public createSaveScheduler(
    resource: Resource,
    options: SaveSchedulerOptions = {},
  ): ScheduledSave {
    return this.saveStatus.createScheduler(resource, options);
  }

  /**
   * Run every save a UI debounce timer is holding (`createSaveScheduler`,
   * `useValue`'s commit debounce) now instead of when its timer fires, and
   * wait for them. For a page about to go away: its timers would die with it.
   */
  public flushScheduledSaves(): Promise<void> {
    return this.saveStatus.flushAll();
  }

  /**
   * Whether an edit waiting for its scheduled save, or being saved, exists
   * only in this page's memory: leaving the page now loses it.
   */
  public hasUnstoredEdits(): boolean {
    return [...this.resources.values()].some(
      resource =>
        resource.hasUnstoredChanges() &&
        (resource.isSaving || this.getSaveState(resource).scheduledCount > 0),
    );
  }

  /** Read status is separate: a queued offline edit can still be fully readable. */
  public getSaveState(resource: Resource): ResourceSaveState {
    return this.saveStatus.getState(resource);
  }

  public subscribeSaveState(
    resource: Resource,
    callback: () => void,
  ): () => void {
    return this.saveStatus.subscribe(resource, callback);
  }

  /** @internal End one round, for example a probe cancelled while it was
   * computed. A newer round of the same drive is left alone. */
  public abandonDriveSync(sync: DriveSyncSession): void {
    const record = this.driveSyncs.get(this.driveSyncKey(sync.drive));
    if (record?.active !== sync) return;
    record.active = undefined;
    this.emitSyncStatus();
  }

  /** @internal End every unfinished round, or only those of one connection.
   * Finished syncs and errors are kept: they still describe the local index. */
  public cancelActiveDriveSyncs(signal?: AbortSignal): void {
    let changed = false;

    for (const record of this.driveSyncs.values()) {
      if (record.active && (!signal || record.active.signal === signal)) {
        record.active = undefined;
        changed = true;
      }
    }

    if (changed) this.emitSyncStatus();
  }

  /** A new local database or identity has an index no sync has vouched for. */
  private resetDriveSyncs(): void {
    this.driveSyncs.clear();
    this.collectionPagesAnsweredByServer.clear();
  }

  private driveSyncKey(drive: string): string {
    return drive ? this.normalizeSubject(drive) : '';
  }

  private activeDriveSyncKeys(): string[] {
    return [...this.driveSyncs]
      .filter(([, record]) => record.active)
      .map(([key]) => key);
  }

  private hasActiveDriveSync(): boolean {
    for (const record of this.driveSyncs.values()) {
      if (record.active) return true;
    }

    return false;
  }

  /** @internal A late write or acknowledgement cannot settle another run. */
  public activeDriveSync(drive: string): DriveSyncSession | undefined {
    return this.driveSyncs.get(this.driveSyncKey(drive))?.active;
  }

  /** Start a reconcile round for `drive`, shown as progress while the probe
   * is computed and until the server has answered every frame of it. It
   * replaces an unfinished round; an earlier finished sync stays on record. */
  public startDriveSync(
    drive: string = this.drive ?? '',
    socket?: Pick<DriveSyncSession, 'signal' | 'skip'>,
  ): DriveSyncSession {
    const sync: DriveSyncSession = {
      drive,
      uploads: 'probe',
      pulling: false,
      writes: [],
      count: 0,
      skip: socket?.skip ?? 0,
      signal: socket?.signal,
    };
    const key = this.driveSyncKey(drive);
    this.driveSyncs.set(key, { ...this.driveSyncs.get(key), active: sync });
    this.emitSyncStatus();

    return sync;
  }

  /**
   * Register a save that is scheduled (debounced) but not yet executed, so
   * sync status keeps reporting pending work during the debounce window.
   * MUST be balanced with exactly one `finishScheduledSave()` once the
   * save has settled (success or failure) or been superseded.
   */
  public startScheduledSave(): void {
    this._scheduledSaves++;
    this.emitSyncStatus();
  }

  /** Balance a `startScheduledSave()`. Call after the scheduled `save()`
   *  settles — not when the timer fires — so the counter overlaps the
   *  outbox/`isSaving` window instead of leaving a gap. */
  public finishScheduledSave(): void {
    this._scheduledSaves = Math.max(0, this._scheduledSaves - 1);
    this.emitSyncStatus();
  }

  public finishDriveSync(
    drive: string,
    count: number,
    timestamp: number,
  ): void {
    this.driveSyncs.delete('');

    if (drive) {
      const syncedDrive = this.normalizeSubject(drive);
      const partial = this.activeDriveSync(drive)?.partial;
      if (
        this.serverUrl &&
        !this.isUnhostedDrive(drive) &&
        !this.getKnownDriveServer(drive) &&
        !this.livesElsewhere(drive)
      )
        this.setDriveServer(syncedDrive, this.serverUrl);
      this.driveSyncs.set(syncedDrive, {
        completed: { drive, count, timestamp },
        partial,
      });

      // Writes the server refused for a missing parent (a drive root it never
      // received) were parked after their retries. This resync is what offers
      // that parent, so try them once more.
      const rearmed = this.outbox.rearmParentBlocked(
        subject =>
          this.normalizeSubject(
            this.driveOf(this.normalizeSubject(subject)),
          ) === syncedDrive,
      );

      if (rearmed > 0) this.scheduleOutboxDrain();
    }

    this.emitSyncStatus();
  }

  /** Local persistence failures and refused uploads both leave the drive incomplete. */
  public failDriveSync(drive: string, message: string, code?: number): void {
    this.driveSyncs.delete('');
    this.driveSyncs.set(this.driveSyncKey(drive), {
      error: { drive, message, code, timestamp: Date.now() },
    });

    this.emitSyncStatus();

    // A node that does not host this drive refuses all of it. Ask the app
    // whether it is an unhosted drive it can keep browser-only, the same as
    // for a refused outbox write. Moving it local clears the error again
    // (`makeDriveLocal`), so the Sync page stops showing the refusal.
    if (isNotEnrolledRefusal(message, code) && this.refusedDriveHandler) {
      void this.healRefusedDrive(
        this.refusedDriveOf(message, code) ?? drive,
        message,
      ).catch(e => console.warn('[Store] refused drive handler failed:', e));
    }
  }

  /** How long a read waits for the local database before asking the
   *  connected server instead. */
  public localReadDeadlineMs(): number {
    for (const record of this.driveSyncs.values()) {
      if (record.active?.pulling) return LOCAL_READ_DEADLINE_DURING_PULL_MS;
    }

    return LOCAL_READ_DEADLINE_MS;
  }

  /** A partially populated local index cannot yet answer collection queries. */
  public isDriveSyncPulling(drive: string = this.drive ?? ''): boolean {
    return this.activeDriveSync(drive)?.pulling ?? false;
  }

  public startDriveSyncPull(drive: string = this.drive ?? ''): void {
    (this.activeDriveSync(drive) ?? this.startDriveSync(drive)).pulling = true;
  }

  /** Whether the local index can answer for `drive`. Not when only a part of
   *  it is readable: the server cannot say which resources of such a drive were
   *  deleted or closed while this device was away, so the index may list them. */
  public hasCompletedDriveSyncFor(drive: string | undefined): boolean {
    const record = drive && this.driveSyncs.get(this.normalizeSubject(drive));

    return !!record && !!record.completed && !record.partial;
  }

  /** Fire once when this drive has finished, returning the unsubscribe function. */
  public onceDriveSynced(drive: string, callback: () => void): () => void {
    const off = this.on(StoreEvents.SyncStatusChanged, () => {
      if (!this.hasCompletedDriveSyncFor(drive)) return;

      off();
      callback();
    });

    return off;
  }

  /** Calls `callback` once the server is connected. Returns the cancel. */
  public onceServerConnected(callback: () => void): () => void {
    const off = this.on(StoreEvents.ConnectionChanged, connected => {
      if (!connected) return;

      off();
      callback();
    });

    return off;
  }

  public getSyncStatus(): StoreSyncStatus {
    const blockedCount = this.outbox.blockedCount;
    // Kept for when the drive gets a server, but owed to none now.
    const localCount = this.unhostedDrives.size
      ? this.outbox
          .pending()
          .filter(e => !e.blocked && this.heldRoute(e.subject)?.at === 'local')
          .length
      : 0;
    const current = this.drive
      ? this.driveSyncs.get(this.normalizeSubject(this.drive))
      : undefined;
    let lastDriveSync = current?.completed;
    let lastDriveSyncError = current?.error;

    if (this.drive) {
      // The public status uses the spelling the caller selected.
      if (lastDriveSync)
        lastDriveSync = { ...lastDriveSync, drive: this.drive };
      if (lastDriveSyncError)
        lastDriveSyncError = { ...lastDriveSyncError, drive: this.drive };
    } else {
      for (const { completed, error } of this.driveSyncs.values()) {
        if (completed && completed.timestamp >= (lastDriveSync?.timestamp ?? 0))
          lastDriveSync = completed;
        if (error && error.timestamp >= (lastDriveSyncError?.timestamp ?? 0))
          lastDriveSyncError = error;
      }
    }

    return {
      serverConnected: this._serverConnected,
      serverConnectionError: this._serverConnectionError,
      syncingDrives: this.activeDriveSyncKeys(),
      syncInProgress:
        this.hasActiveDriveSync() ||
        this.outbox.isDraining ||
        this.saveStatus.hasActiveSaves ||
        this._scheduledSaves > 0,
      pendingDirtyCount:
        this.outbox.size -
        blockedCount -
        localCount +
        this.saveStatus.countOutsideOutbox() +
        this._scheduledSaves,
      blockedCount,
      serverUrl: this.serverUrl,
      drive: this.drive,
      clientDbReady: this.clientDb?.isReady ?? false,
      clientDbAttached: !!this.clientDb,
      clientDbError: this.clientDb?.initError?.message,
      lastDriveSync,
      lastDriveSyncError,
    };
  }

  /** The drive's Trash folder if the store already knows it. Never fetches. */
  public peekTrashFolder(drive: string | undefined): string | undefined {
    return trashOps.peekTrashFolder(this, drive);
  }

  /** The drive's Trash folder, created on first use. */
  public getOrCreateTrashFolder(
    drive: string,
    opts?: SaveOptions,
  ): Promise<string> {
    return trashOps.getOrCreateTrashFolder(this, drive, opts);
  }

  /**
   * Parks a resource in the drive's Trash and remembers its old parent.
   * Throws for content-addressed properties; false when nothing was done.
   */
  public trash(
    subject: string,
    drive: string,
    opts?: SaveOptions,
  ): Promise<boolean> {
    return trashOps.moveToTrash(this, subject, drive, opts);
  }

  /** Moves a trashed resource back to where it came from (or the drive root). */
  public restore(
    subject: string,
    drive: string,
    opts?: SaveOptions,
  ): Promise<void> {
    return trashOps.restoreFromTrash(this, subject, drive, opts);
  }

  /**
   * Whether a resource is in the drive's Trash: directly, or with `deep` also
   * under a trashed ancestor (only already-loaded ancestors are read).
   */
  public isTrashed(
    subjectOrResource: string | Resource,
    drive: string | undefined,
    opts?: trashOps.IsTrashedOptions,
  ): boolean {
    return trashOps.isTrashed(this, subjectOrResource, drive, opts);
  }

  public async notifyResourceSaved(resource: Resource): Promise<void> {
    await this.eventManager.emit(StoreEvents.ResourceSaved, resource);
  }

  public async notifyResourceManuallyCreated(
    resource: Resource,
  ): Promise<void> {
    const now = Date.now();
    // Prune stale entries: anything older than the longest plausible
    // consume window (5× the default 2s). Otherwise unsubscribed
    // creations accumulate forever — small leak in practice but
    // visible under fuzzing/bulk-creation tests.
    const cutoff = now - 10_000;

    for (const [subject, ts] of this.recentlyCreatedSubjects) {
      if (ts < cutoff) this.recentlyCreatedSubjects.delete(subject);
    }

    this.recentlyCreatedSubjects.set(resource.subject, now);
    await this.eventManager.emit(StoreEvents.ResourceManuallyCreated, resource);
  }

  /**
   * Tells listeners that the person's own action in this page gave `app` this
   * exact `code`. Only for code that was just saved, never for code that is
   * merely found on a resource.
   *
   * An edit of existing code also gives `previous`: the code that was on the
   * resource just before this one was set. Leave it out when the person chose
   * the whole of `code`, as for a new app or another version of a package.
   */
  public async notifyAppCodeSaved(
    app: string,
    code: string | Uint8Array,
    previous?: string,
  ): Promise<void> {
    await this.eventManager.emit(StoreEvents.AppCodeSaved, app, code, previous);
  }

  /**
   * Returns true and clears the flag if {@link notifyResourceManuallyCreated}
   * fired for this subject within `windowMs`. Call from `useEffect` on mount
   * (not `useState`) — this mutates store state and is not safe to run during
   * render. The clear means only the first caller wins, which is fine for the
   * one-of-many-mounts race this is meant to plug.
   */
  public consumeRecentlyCreated(subject: string, windowMs = 2000): boolean {
    const ts = this.recentlyCreatedSubjects.get(subject);
    if (ts === undefined) return false;
    this.recentlyCreatedSubjects.delete(subject);

    return Date.now() - ts <= windowMs;
  }

  /** Parses the HTML document for `JSON-AD` data in <meta> tags, adds it to the
   *  store. Returns the subjects, to {@link revalidate} once the local database
   *  is on its way. */
  public parseMetaTags(): string[] {
    const subjects: string[] = [];
    const metaTags = document.querySelectorAll(
      'meta[property="json-ad-initial"]',
    );
    const parser = new JSONADParser();

    metaTags.forEach(tag => {
      const content = tag.getAttribute('content');

      if (content === null) {
        return;
      }

      // Decode base64 content safely as UTF-8
      const jsonString = new TextDecoder().decode(
        Uint8Array.from(atob(content), c => c.charCodeAt(0)),
      );
      const json = JSON.parse(jsonString);

      for (const r of parser.parse(json)) {
        this.addResource(r);
        subjects.push(r.subject);
      }
    });

    return subjects;
  }

  /**
   * Fetches all Classes and Properties from your current server, including external resources.
   * This helps to speed up time to interactive, but may not be necessary for all applications.
   */
  public async preloadPropsAndClasses(): Promise<void> {
    // TODO: use some sort of CollectionBuilder for this.
    await Promise.all([
      this.fetchResourceFromServer(this.buildPreloadUrl('/classes')),
      this.fetchResourceFromServer(this.buildPreloadUrl('/properties')),
    ]);
  }

  /** Sends an HTTP POST request to the server to the Subject. Parses the returned Resource and adds it to the store. */
  public async postToServer<R extends OptionalClass = Server.EndpointResponse>(
    url: string,
    data?: ArrayBuffer | string,
  ): Promise<Resource<R>> {
    return this.fetchResourceFromServer(url, {
      body: data,
      noWebSocket: true,
      method: 'POST',
    });
  }

  /** Build a `/classes` or `/properties` preload URL with the
   *  `include_external + include_nested + page_size=999` triple
   *  every preload uses. */
  private buildPreloadUrl(path: string): string {
    const url = new URL(path, this.serverUrl);
    url.searchParams.set('include_external', 'true');
    url.searchParams.set('include_nested', 'true');
    url.searchParams.set('page_size', '999');

    return url.toString();
  }

  /** True while `Resource.destroy()` has removed `subject` locally but the
   *  signed destroy commit is still queued in the outbox (offline, or the
   *  POST has not acked yet). Incoming state for such a subject is stale by
   *  definition and must not resurrect it. */
  public hasPendingDestroy(subjectRaw: string): boolean {
    const subject = this.normalizeSubject(subjectRaw);
    const entry = this.outbox.getEntry(this.aliases.get(subject) ?? subject);

    return !!entry?.signedDestroy && !isMadeAgain(entry);
  }

  /**
   * True when this store has destroyed `subject`.
   *
   * The one answer every consumer of a live query asks before admitting a
   * member: the query it is reading may have been answered before the destroy
   * landed. Broader than {@link hasPendingDestroy}, which only covers the
   * window before the server acks — the stale answer usually arrives after it.
   */
  public isDestroyed(subjectRaw: string): boolean {
    return this._destroyed.has(this.resolveSubject(subjectRaw));
  }

  /**
   * Forget that `subject` was destroyed, for the rare case where one is
   * legitimately created again under the same subject (an unhosted drive
   * rebuilt in place, a test fixture). Called by {@link newResource}; a
   * resource arriving from a query or a push never clears a tombstone,
   * because that is the resurrection this set exists to stop.
   */
  public clearDestroyed(subjectRaw: string): void {
    const subject = this.resolveSubject(subjectRaw);
    this._destroyed.delete(subject);
    this._slotDestroyedAt.delete(subject);
  }

  /** When this store destroyed a slot (Unix ms), `undefined` if it did not. */
  public slotDestroyedAt(subjectRaw: string): number | undefined {
    return this._slotDestroyedAt.get(this.resolveSubject(subjectRaw));
  }

  /** Whether `update` is a slot this store destroyed, made again since. */
  private isSlotMadeAgain(subject: string, update: Uint8Array): boolean {
    const gone = this.slotDestroyedAt(subject);
    if (gone === undefined || !LoroLoader.isLoaded()) return false;
    const madeAt = slotMadeAtOf(update);

    return madeAt !== undefined && madeAt > gone;
  }

  /** Whether this device holds a slot, or still has to send one, that was made
   *  after `destroyedAt` (Unix ms). */
  private isSlotNewerThan(subject: string, destroyedAt: number): boolean {
    if (!isSlotSubject(subject)) return false;
    const doc = this.resources.get(subject)?.getLoroDoc();
    const madeAt =
      (doc && slotMadeAt(doc)) ??
      this.outbox.getEntry(subject)?.signedGenesis?.createdAt;

    return madeAt !== undefined && madeAt > destroyedAt;
  }

  /**
   * The moment a removed slot counts as destroyed. Told by a server without a
   * time, it is when the copy that goes was made: anything stale is as old,
   * and no clock of this device can be ahead of whoever makes it again.
   */
  private markSlotDestroyed(
    subject: string,
    destroyedAt?: number,
  ): number | undefined {
    const doc = this.resources.get(subject)?.getLoroDoc();
    const at = destroyedAt ?? (doc && slotMadeAt(doc));
    const known = this._slotDestroyedAt.get(subject);
    const latest = Math.max(known ?? 0, at ?? (known ? 0 : getTimestampNow()));
    this._slotDestroyedAt.set(subject, latest);

    return at === undefined && known === undefined ? undefined : latest;
  }

  /** Records the tombstone, evicting the oldest once the cap is reached. */
  private markDestroyed(subject: string): void {
    // Re-inserting moves the subject to the end of the iteration order, so a
    // subject destroyed twice is treated as the more recent of the two.
    this._destroyed.delete(subject);
    this._destroyed.add(subject);

    while (this._destroyed.size > Store.DESTROYED_LIMIT) {
      const oldest = this._destroyed.values().next().value;

      if (oldest === undefined) break;
      this._destroyed.delete(oldest);
      this._slotDestroyedAt.delete(oldest);
    }
  }

  /**
   * Removes resource from this store, does not delete it from the server, use `resource.destroy()` to delete it from the server.
   * `destroyedAt` is the time of the destroy commit (Unix ms), when there is
   * one. Only a slot needs it: word of a deletion can come in after the slot was
   * made again, and that one stays.
   */
  public removeResource(
    subjectRaw: string,
    shouldNotify = true,
    destroyedAt?: number,
  ): void {
    const resolved = this.resolveSubject(subjectRaw);
    if (
      destroyedAt !== undefined &&
      this.isSlotNewerThan(resolved, destroyedAt)
    )
      return;

    const slotGoneAt = isSlotSubject(resolved)
      ? this.markSlotDestroyed(resolved, destroyedAt)
      : undefined;

    // The in-memory half of the tombstone below. Recorded before the eviction
    // notifies, so a listener that reacts by re-reading a query already sees
    // the subject as destroyed and drops it from the answer.
    this.markDestroyed(resolved);

    if (isLensSubject(resolved)) {
      const lens = this.lenses.get(resolved);

      this.lenses.remove(resolved);

      if (lens) this.rematerializeLensed(lens.from, lens.to);
    }

    // Tombstone in ClientDb (OPFS) so the resource doesn't reappear after a
    // page reload. The in-memory `resources` map is wiped on reload, but the
    // WASM DB persists; without this, cascade-deleted children survive
    // restart and re-render.
    //
    // Counted while it is in flight, because until the worker has written it
    // this deletion exists only in memory — reload now and the resource comes
    // back. `pendingDirtyCount === 0` is documented to mean "safe to reload,
    // nothing will be lost", and a delete that un-deletes itself is exactly
    // the kind of loss that claim is about. It was fire-and-forget, so the
    // status read as settled during the one window where it was not.
    if (this.clientDb) {
      this.startScheduledSave();
      void this.clientDb
        .removeResource(resolved, slotGoneAt)
        .catch(() => undefined)
        .then(() => this.finishScheduledSave());
    }

    this.evictResource(subjectRaw, shouldNotify);
  }

  /** Forget an in-memory cache entry without deleting or tombstoning its data. */
  public evictResource(subjectRaw: string, shouldNotify = true): void {
    const resolved = this.resolveSubject(subjectRaw);
    // A subsequently loaded resource must not inherit the old cache stamp.
    this.lastPersisted.delete(resolved);
    this._withoutLoroHistory.delete(resolved);
    this._readFromServer.delete(resolved);

    const drive = shouldNotify ? this.driveOfSubject(resolved) : undefined;

    if (this.resources.delete(resolved)) {
      if (shouldNotify) {
        this.eventManager.emit(StoreEvents.ResourceRemoved, subjectRaw, drive);
      }
    }
  }

  /**
   * Changes the Subject of a Resource. Checks if the new name is already taken,
   * errors if so.
   */
  public async renameSubject(
    resource: Resource,
    newSubjectRaw: string,
  ): Promise<void> {
    const newSubject = this.normalizeSubject(newSubjectRaw);
    Client.tryValidSubject(newSubject);
    const oldSubject = this.normalizeSubject(resource.subject);

    if (await this.checkSubjectTaken(newSubject)) {
      throw Error(`New subject name is already taken: ${newSubject}`);
    }

    resource.setSubject(newSubject);

    const subs = this.subscribers.get(oldSubject) ?? [];
    this.subscribers.set(newSubject, subs);
    this.removeResource(oldSubject);

    this.addResource(resource);
  }

  /**
   * Sets the current Agent, used for signing commits. Authenticates all open
   * websockets, and retries previously failed fetches.
   *
   * Warning: doing this stores the Private Key of the Agent in memory. This
   * might have security implications for your application.
   */
  public setAgent(agent: Agent | undefined): void {
    // The current drive is an account context, not a server preference. Clear
    // it before reauthenticating, so the next identity never subscribes or
    // reconciles the previous identity's private workspace.
    if (this.agent?.subject !== agent?.subject) {
      this.driveServers.clear();
      this.resetDriveSyncs();
      this.clientDbIsNew = false;
      // Each account has its own local database: revalidate once per session
      // for the next account too.
      this._revalidated.clear();
    }

    if (this.agent && this.agent.subject !== agent?.subject) {
      this.stopTaskWork();
      this.setDrive('');
    }

    this.agent = agent;

    // The outbox is identity-scoped: rebind to this agent's own queue so a new
    // identity never drains a previous agent's commits (whose `did:ad:<sig>`
    // subjects can't be re-signed by anyone else — they'd 401 forever).
    this.outbox.rebind(agent?.subject);
    this.releaseHeldFor(agent);
    // Drain the now-loaded queue for this agent (no-ops if empty/offline).
    this.scheduleOutboxDrain();

    if (agent && agent.subject) {
      if (hasBrowserAPI() && !this.noServer) {
        // Fire-and-forget here: this is a side effect on agent change,
        // not a precondition of a specific request. The HTTP request
        // path (`Client.fetchResourceHTTP`) re-installs the cookie if
        // it's missing, and awaits it there.
        setCookieAuthentication(this.serverUrl, agent).catch(() => undefined);
      }

      this.webSockets.forEach(ws => {
        ws.authenticate(true).catch(e => {
          if (e instanceof RequestCancelledError) return;
          this.notifyError(e);
        });
      });

      // Fire-and-forget: a returning pre-DID user should get their name and
      // drives back, but signing in must not block on it or fail because of
      // it.
      void this.adoptLegacyAgentIdentity(agent);
    } else {
      if (hasBrowserAPI() && !this.noServer) {
        removeCookieAuthentication();
      }
    }

    this.eventManager.emit(StoreEvents.AgentChanged, agent);

    // After the event: an app that keeps one database per agent detaches the
    // previous agent's on it, and this must not bind that one.
    void this.bindOutboxDatabase();
  }

  /**
   * Carries a pre-DID identity's own details onto its DID.
   *
   * Before DIDs, an Agent lived at `https://server/agents/{pubkey}` — and that
   * resource is what holds the user's `name` and, crucially, the `drives` they
   * own. Signing in derives `did:ad:agent:{pubkey}` from the key and mints a
   * fresh Agent there: correct identity, empty resource. It then shadows the
   * real one permanently, so the user is not shown an error — they are shown
   * an account that looks brand new, with no name and no drives, which is what
   * empties the sidebar.
   *
   * The old subject survives only inside the secret ({@link
   * legacySubjectFromSecret}), so this runs on the client: the server never
   * sees a secret and cannot do this itself.
   *
   * Only ever FILLS IN. A property already set on the DID Agent is left alone,
   * so this converges after one run and a user who renames themselves later is
   * never reverted on the next sign-in. That also makes it safe for the
   * already-signed-in case, where a bare Agent is sitting at the DID and needs
   * merging into rather than replacing.
   */
  /**
   * Finds a pre-DID Agent's resource, given the subject its secret was issued
   * under.
   *
   * The secret records where the identity was *created*, which is not
   * necessarily where its data lives now — migrating a store moves every
   * resource onto the new server's origin. A secret issued by
   * `https://atomicdata.dev` is used to sign in to a staging or local copy of
   * that same data, and the old absolute URL then resolves to nothing (or, on
   * a machine with network access, to the real production server — which is
   * worse).
   *
   * So the path is what carries over, not the origin: `/agents/{pubkey}` on
   * *this* server is tried first. The original is kept as a fallback for the
   * case the secret really does describe another, still-live server. An
   * account whose Agent now lives at `atomic:agent:{pubkey}` has no resource
   * at the old path at all, so that subject is a candidate too, but the last
   * one: it is also the subject of the agent signing in, which this device or
   * server usually holds as an empty Agent. Asked before the old server, it
   * always answers, and the name and drives there are never read.
   */
  /** Whether this store keeps a socket to its server that is not open now. */
  private isAwaitingServer(): boolean {
    return (
      !this._serverConnected &&
      !this.noServer &&
      this.serverUrlWithoutSocket !== this.serverUrl &&
      this.webSockets.has(this.serverUrl)
    );
  }

  /** Agents whose legacy migration has already been started — see
   *  `adoptLegacyAgentIdentity`. */
  private legacyAdoptionRuns = new Set<string>();

  private async fetchLegacyAgentResource(
    legacySubject: string,
  ): Promise<Resource | undefined> {
    const onThisServer = legacySubject.replace(
      /^https?:\/\/[^/]+/,
      this.serverUrl,
    );

    const pubkey = /\/agents\/([^/?#]+)$/.exec(legacySubject)?.[1];
    const candidates = [
      ...new Set([
        onThisServer,
        legacySubject,
        ...(pubkey ? [`${ATOMIC_AGENT_PREFIX}${pubkey}`] : []),
      ]),
    ];

    for (const candidate of candidates) {
      try {
        // Bounded: these are servers this device may never reach, and an
        // unbounded await here is felt as a frozen sign-in rather than a slow
        // one. A late answer is no use once we have stopped waiting.
        const resource = await withDeadline(
          this.getResource(candidate),
          LEGACY_FETCH_DEADLINE_MS,
          undefined,
        );

        if (resource && !resource.error) return resource;

        console.warn(
          `[atomic] Previous account not readable at '${candidate}'${
            resource ? '' : ' (timed out)'
          }.`,
        );
      } catch (e) {
        console.warn(
          `[atomic] Previous account not readable at '${candidate}': ${describeError(e)}`,
        );
      }
    }

    return undefined;
  }

  /**
   * Everything an agent needs on the way in: a home drive that exists, and —
   * for a pre-DID account — the name and drives the old server holds.
   *
   * `setAgent` fires this and forgets it, and an app sets an agent more than
   * once while booting (a node's own agent, then the signed-in one, then a
   * rehydrate). Keyed on the agent, not a bare boolean: signing out and into a
   * different account must still run. The key is added before the first await
   * so concurrent callers collapse onto one run rather than racing.
   */
  private async adoptLegacyAgentIdentity(agent: Agent): Promise<void> {
    const legacySubject = agent.legacySubject;

    // Checked before the guard is claimed: an agent that gains a legacy
    // subject after the first `setAgent` must still be able to migrate.
    if (!legacySubject || !agent.subject) return;

    if (this.legacyAdoptionRuns.has(agent.subject)) return;

    // A server that is still starting (the desktop app's own node) has not said
    // what it holds. Going on without it made the personal drive again next to
    // the real one, and the saves failed.
    if (this.isAwaitingServer()) {
      const unsubscribe = this.on(StoreEvents.ConnectionChanged, connected => {
        if (!connected && this.agent === agent) return;
        unsubscribe();
        if (this.agent === agent) void this.adoptLegacyAgentIdentity(agent);
      });

      return;
    }

    this.legacyAdoptionRuns.add(agent.subject);

    try {
      const legacy = await this.fetchLegacyAgentResource(legacySubject);

      if (!legacy) {
        // Loud on purpose. This used to return in silence, so a migration that
        // never ran was indistinguishable from one that found nothing to do —
        // and the once-per-agent guard means it will not be retried.
        console.warn(
          `[atomic] Migration skipped: could not read the previous account at '${legacySubject}'.`,
        );

        return;
      }

      const current = await this.getResource(agent.subject);

      if (current.error) {
        console.warn(
          `[atomic] Migration skipped: this agent's own resource did not load (${current.error.message}).`,
        );

        return;
      }

      // Identity only. `drives` is deliberately NOT carried onto the Agent:
      // the two models keep that list in different places, and putting it back
      // where the old one had it is actively harmful — see
      // `adoptLegacyDriveList`.
      const carried: [string, unknown][] = [];

      for (const prop of [core.properties.name, core.properties.description]) {
        const existing = current.get(prop);
        const isEmpty =
          existing === undefined ||
          existing === null ||
          existing === '' ||
          (Array.isArray(existing) && existing.length === 0);

        if (!isEmpty) continue;

        const inherited = legacy.get(prop);

        if (inherited === undefined || inherited === null) continue;

        carried.push([prop, inherited]);
      }

      if (carried.length > 0) {
        for (const [prop, value] of carried) {
          await current.set(prop, value as never, false);
        }

        await current.save();
      }

      await this.adoptLegacyDriveList(agent, legacy, current);
    } catch (e) {
      // Best effort. A failure here leaves the user signed in with an empty
      // profile — bad, but not as bad as failing the sign-in itself. Say so:
      // an empty profile with no explanation reads as "migration is broken"
      // when it is usually one unreachable server.
      console.warn(
        `[atomic] Migrating the previous account failed: ${describeError(e)}`,
      );
    }
  }

  /**
   * Restores the drives a pre-DID user owned, into the list the app actually
   * reads.
   *
   * The two models disagree on where that list lives. The old server kept
   * `drives` on the Agent; the current one keeps it on the user's private
   * drive — the per-user home index — which is what `useSavedDrives` reads.
   * Copying the old list onto the Agent therefore restores nothing: "My
   * drives" stays empty because nothing looks there.
   *
   * Worse, it actively misleads. With no `privateDrive` set,
   * `fetchPrivateDriveSubject` falls back to `drives[0]` on the Agent — so
   * one arbitrary drive out of the whole list gets promoted to "Private
   * drive" and the other 52 vanish. These are ordinary drives the user owns,
   * not their private one.
   *
   * So the list goes on the private drive. Union, never replace: drives
   * already in the list stay, and one that was deliberately unstarred is not
   * resurrected on the next sign-in — only genuinely-missing ones are added.
   *
   * A migrated user usually has NO private drive: the old server never had the
   * concept, so nothing set `privateDrive`, and a legacy secret carries no
   * `initialDrive` either. Returning in that case — as this used to — skips
   * the adoption in precisely the situation the function exists for, which is
   * why "My drives" stayed empty while one drive was mislabelled "Private
   * drive". So provision one instead, the same way onboarding does.
   */
  /**
   * Whether a drive subject inherited from a pre-DID account is worth putting
   * in front of the user on THIS server.
   *
   * A years-old `drives` list is a history of everywhere its owner ever had a
   * drive, not a list of drives that exist here. A real one contained 53
   * entries, of which only 26 were well-formed and local: 11 pointed at
   * long-dead dev servers (`http://localhost:9883/…`,
   * `http://dawdawda.localhost:9883/…`) and 15 carried a subdomain spliced
   * into the path by the migration (`internal:/staging:/drive/…`).
   *
   * Adopting those verbatim is not merely untidy. A drive list is fetched, so
   * a `localhost` entry makes an app served from a public origin fire requests
   * at the machine of whoever signed in — which, if they happen to run a local
   * server on that port, quietly returns THEIR data. The rest 404 in a loop and
   * bury the console.
   *
   * So: keep DIDs (portable by construction) and subjects on this server's own
   * origin; drop everything else. A drive that genuinely lives elsewhere is not
   * lost — it is still on the legacy Agent, and "Open by URL" reaches it.
   */
  /**
   * `legacyOrigin` is the origin of the legacy Agent resource this list came
   * from. Drives sitting there are adoptable even though they are not on the
   * current server: that origin is the account being migrated away from, and
   * the user just authenticated against it, so it is not an arbitrary
   * third party. Without this a pre-DID account migrating to a desktop node
   * or a self-hosted server loses its entire drive list, since none of the
   * subjects can match the new home's origin.
   *
   * Everything else still has to be same-origin. That keeps the case this
   * filter exists for: a stale list naming `http://localhost:9883` must never
   * make a hosted app issue requests at the user's own machine.
   */
  private isAdoptableDriveSubject(
    subject: string,
    legacyOrigin?: string,
  ): boolean {
    if (isAtomicIdentifier(subject)) return true;

    if (isMangledLegacySubject(subject)) return false;

    try {
      const { origin } = new URL(subject);

      if (origin === new URL(this.serverUrl).origin) return true;

      return legacyOrigin !== undefined && origin === legacyOrigin;
    } catch {
      // Unparseable, and not a DID: nothing can be done with it.
      return false;
    }
  }

  private async adoptLegacyDriveList(
    agent: Agent,
    legacy: Resource,
    didAgent: Resource,
  ): Promise<void> {
    // An earlier build parked the list on the Agent. Treat that as a source
    // too, so an account migrated by that version is repaired rather than
    // stranded.
    // Where the legacy list came from — see `isAdoptableDriveSubject`.
    let legacyOrigin: string | undefined;

    try {
      legacyOrigin = new URL(legacy.subject).origin;
    } catch {
      legacyOrigin = undefined;
    }

    const inherited = [
      ...legacy.getSubjects(server.properties.drives),
      ...didAgent.getSubjects(server.properties.drives),
    ].filter(subject => this.isAdoptableDriveSubject(subject, legacyOrigin));

    if (inherited.length === 0) return;

    const agentName = legacy.get(core.properties.name) as string | undefined;
    // A home is titled after whoever owns it, so a migrated account keeps its
    // own name here too. No literal for the nameless case: `ensurePrivateDrive`
    // has the default, and a copy of it here is a copy that can drift.
    const privateDrive = await this.ensurePrivateDrive(
      agentName?.trim() ? `${agentName.trim()}'s Drive` : undefined,
      { agentName },
    );

    if (privateDrive.error) return;

    const privateDriveSubject = privateDrive.subject;

    const already = new Set(privateDrive.getSubjects(server.properties.drives));
    const missing = inherited.filter(
      subject => subject !== privateDriveSubject && !already.has(subject),
    );

    if (missing.length === 0) return;

    privateDrive.push(server.properties.drives, missing, true);
    await privateDrive.save();
  }

  /**
   * Sets the Server base URL, without the trailing slash.
   *
   * `connect: false` keeps the socket closed — see `StoreOpts.connect`.
   */
  public setServerUrl(url: string, { connect = true } = {}): void {
    Client.tryValidSubject(url);

    if (url.substring(-1) === '/') {
      throw Error('baseUrl should not have a trailing slash');
    }

    const previous = this.serverUrl;

    this.serverUrl = url;

    // Switching servers: tear down the old socket and reset the connection
    // status. `serverConnected` / `serverConnectionError` describe *the current
    // server*, so a leftover socket is not just waste — it keeps retrying and
    // overwriting them, which surfaces the previous server's error on the new
    // server's card.
    if (previous && previous !== url) {
      this.resetDriveSyncs();
      const stale = this.webSockets.get(previous);

      if (stale) {
        stale.close();
        this.webSockets.delete(previous);
        this.reads.detachServer();
      }

      this.setServerConnected(false);
    }

    this.eventManager.emit(StoreEvents.ServerURLChanged, url);

    if (!connect) this.serverUrlWithoutSocket = url;

    if (supportsWebSockets()) {
      let userDisconnected = false;

      try {
        userDisconnected =
          typeof localStorage !== 'undefined' &&
          localStorage.getItem('ws-disconnected') === '1';
      } catch {
        // Blocked storage: treat the person as connected.
      }

      if (!userDisconnected && url !== this.serverUrlWithoutSocket) {
        this.openWebSocket(url);
      }
    }
  }

  /** Returns the current Drive subject, or `undefined` if no drive
   *  has been selected. Callers must handle the absent case rather
   *  than treat the server URL as a drive — see the type doc on
   *  `private drive` for why. */
  public getDrive(): string | undefined {
    return this.drive;
  }

  /** The drive switcher's selection, including an explicitly opened server root. */
  public getDriveSelection(): string | undefined {
    return this.selectedRoot ?? this.drive;
  }

  /** Sets the current Drive.
   *
   *  A DID (or other non-HTTP subject) is a drive. An HTTP URL with a
   *  path is also a drive — including one whose origin is not this
   *  store's home server. Those are fetched cross-origin; `serverUrl`
   *  stays put. Only a *bare* HTTP origin (`https://host`, no path) is
   *  treated as `setServerUrl`, and does not become `this.drive`. That
   *  split is what prevents SYNC_VV / encodeSub from running against a
   *  host URL, which `collect_drive_subjects` cannot enumerate cheaply.
   *
   *  Both forms still persist to localStorage and fire `DriveChanged`
   *  so AppSettings-style UI mirrors stay in sync.
   */
  public setDrive(drive: string): void {
    const previous = this.drive;

    if (drive && Client.isBareHttpOrigin(drive)) {
      this.setServerUrl(new URL(drive).origin);
      this.selectedRoot = drive;
    } else {
      this.selectedRoot = undefined;
      this.drive = drive || undefined;
    }

    if (typeof window !== 'undefined') {
      try {
        localStorage.setItem('drive', JSON.stringify(drive));
      } catch (e) {
        // A full or blocked storage (QuotaExceededError, SecurityError) only
        // costs the person this drive being remembered after a reload; it must
        // not unwind the effect that selected it.
        console.warn('[Store] could not persist the current drive:', e);
      }
    }

    // The socket abandons pending probes when changing workspaces.
    if (previous !== this.drive) this.cancelActiveDriveSyncs();

    this.eventManager.emit(StoreEvents.DriveChanged, drive);
  }

  /** Opens a WebSocket for this Atomic Server URL */
  public openWebSocket(url: string) {
    // Check if we're running in a webbrowser
    if (supportsWebSockets()) {
      if (this.webSockets.has(url)) {
        return;
      }

      this.webSockets.set(url, new WSClient(url, this));
    } else {
      console.warn('WebSockets not supported, no window available');
    }
  }

  /**
   * Force-reconnect to the server by dropping and recreating the WebSocket.
   *
   * Resolves once the new socket is open and `serverConnected` flips back
   * to `true`. Rejects with the connection error if the socket closes or
   * fails before that happens, or if `timeoutMs` elapses with no outcome.
   *
   * Returning a promise lets callers route reconnect failures through the
   * standard `store.notifyError(e)` pipeline (and therefore through the
   * global `StoreEvents.Error` toast) instead of polling sync status to
   * detect the failure themselves.
   */
  public reconnect(timeoutMs = 15000): Promise<void> {
    const url = this.serverUrl;

    if (!url) return Promise.resolve();

    return new Promise<void>((resolve, reject) => {
      let unsub: (() => void) | undefined;
      const timer = setTimeout(() => {
        unsub?.();
        reject(
          new Error(
            `Reconnect to ${url} timed out after ${timeoutMs}ms. Check that the server is running and reachable.`,
          ),
        );
      }, timeoutMs);

      unsub = this.on(StoreEvents.ConnectionChanged, connected => {
        if (connected) {
          clearTimeout(timer);
          unsub?.();
          resolve();
        } else if (this._serverConnectionError) {
          // A disconnect without an error message is the synchronous
          // teardown step below — keep waiting for the real outcome.
          clearTimeout(timer);
          unsub?.();
          reject(new Error(this._serverConnectionError));
        }
      });

      // Tear down + reopen. The `setServerConnected(false)` here fires
      // `ConnectionChanged` with `_serverConnectionError === undefined`,
      // which the listener above ignores.
      const existing = this.webSockets.get(url);

      if (existing) {
        existing.close();
        this.webSockets.delete(url);
        this.reads.detachServer();
      }

      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem('ws-disconnected');
      }

      this.setServerConnected(false);
      this.openWebSocket(url);
    });
  }

  /**
   * Close the WebSocket connection. Persists across refresh until
   * reconnect(), for every store on this origin; not with `remember` false,
   * for a host that is done with this store rather than a person who wants
   * to be offline.
   */
  public disconnect(remember = true): void {
    const existing = this.webSockets.get(this.serverUrl);

    if (existing) {
      existing.close();
      this.webSockets.delete(this.serverUrl);
      this.reads.detachServer();
    }

    if (remember && typeof localStorage !== 'undefined') {
      try {
        localStorage.setItem('ws-disconnected', '1');
      } catch (e) {
        console.warn('[Store] could not persist the disconnected state:', e);
      }
    }
  }

  /**
   * Subscribe to changes for a resource. The callback fires on every
   * `notify` for that subject (local commits + remote pushes).
   * Returns an unsubscriber. Per-property subscriptions are handled
   * separately by `Resource.on(ResourceEvents.LocalChange)`.
   */
  public subscribe(subject: string, callback: ResourceCallback): () => void {
    if (subject === undefined) {
      throw Error('Cannot subscribe to undefined subject');
    }

    const normalized = this.normalizeSubject(subject);

    return this.addLoroSubscriber(
      this.subscribers,
      normalized,
      callback,
      () => this.subscribeWebSocket(normalized),
      () =>
        this.getWebSocketForSubject(normalized)?.unsubscribeAgentProfile(
          normalized,
        ),
    );
  }

  /**
   * Keep changes to `subject`, and to its children, arriving while the app
   * runs. The open drive's subscription covers everything in it; this is for
   * what lives elsewhere and was shared with you on its own, like a chatroom
   * in someone else's drive, which that subscription can never reach.
   * Survives reconnects. Returns a function that lets go.
   */
  public subscribeLive(subject: string): () => void {
    const normalized = this.normalizeSubject(subject);
    const count = this.liveSubjects.get(normalized) ?? 0;
    this.liveSubjects.set(normalized, count + 1);

    if (count === 0) {
      this.getWebSocketForSubject(normalized)?.subscribeResource(normalized);
    }

    return () => {
      const left = (this.liveSubjects.get(normalized) ?? 1) - 1;

      if (left > 0) {
        this.liveSubjects.set(normalized, left);

        return;
      }

      this.liveSubjects.delete(normalized);
      this.getWebSocketForSubject(normalized)?.unsubscribeResource(normalized);
    };
  }

  /** Drive resources use drive-wide fan-out. Mounted agent profiles also need
   * a targeted subscription: another user's profile is outside our drive. */
  public subscribeWebSocket(subject: string): void {
    if (!this._serverConnected) return;
    const normalized = this.normalizeSubject(subject);

    if (
      normalized === unknownSubject ||
      normalized.includes('/commits/') ||
      isCommitSubject(normalized) ||
      this.isUnhostedSubject(normalized)
    ) {
      return;
    }

    try {
      const ws = this.getWebSocketForSubject(subject);
      if (this.subscribers.has(normalized))
        ws?.subscribeAgentProfile(normalized);
    } catch (e) {
      console.error(e);
    }
  }

  // === Loro CRDT Sync ===

  /** Add `callback` to `map[subject]` and return an unsubscriber.
   *  `onFirstAdd` fires when the list goes 0 → 1 (per-subject WS
   *  subscribe). `onLastRemove` fires when it goes 1 → 0 (WS
   *  unsubscribe). Used by both Loro sync and Loro ephemeral
   *  channels — same shape, different transport hooks. */
  private addLoroSubscriber<T>(
    map: Map<string, T[]>,
    subject: string,
    callback: T,
    onFirstAdd?: () => void,
    onLastRemove?: () => void,
  ): () => void {
    const existing = map.get(subject);

    if (existing) {
      existing.push(callback);
    } else {
      map.set(subject, [callback]);
      onFirstAdd?.();
    }

    return () => {
      const subs = map.get(subject);
      if (!subs) return;
      const filtered = subs.filter(c => c !== callback);

      if (filtered.length === 0) {
        map.delete(subject);
        onLastRemove?.();
      } else {
        map.set(subject, filtered);
      }
    };
  }

  /**
   * Subscribe to vector index activity for a drive: registers `callback` for
   * {@link StoreEvents.Indexing} and opens the websocket subscription
   * (`SUBSCRIBE_INDEX_STATUS`). The server sends an immediate `INDEX_STATUS`.
   * The returned function removes both the listener and the websocket subscription.
   */
  public subscribeIndexStatus(
    driveSubject: string,
    callback: IndexingStatusCallback,
  ): () => void {
    if (
      driveSubject === unknownSubject ||
      !this.isLiveSyncedDrive(driveSubject)
    ) {
      return () => {};
    }

    const unsubEvent = this.on(StoreEvents.Indexing, driveSubject, callback);
    const previous = this.indexSubscriptions.get(driveSubject) ?? 0;
    this.indexSubscriptions.set(driveSubject, previous + 1);
    let subscribed = true;

    try {
      const ws =
        this.getDefaultWebSocket() ?? this.getWebSocketForSubject(driveSubject);
      if (!previous) ws?.subscribeIndexStatus(driveSubject);
    } catch (e) {
      console.error(e);
    }

    return () => {
      if (!subscribed) return;
      subscribed = false;
      unsubEvent();
      const count = this.indexSubscriptions.get(driveSubject) ?? 0;

      if (count > 1) {
        this.indexSubscriptions.set(driveSubject, count - 1);

        return;
      }

      this.indexSubscriptions.delete(driveSubject);
      if (!this.isLiveSyncedDrive(driveSubject)) return;

      try {
        const ws =
          this.getDefaultWebSocket() ??
          this.getWebSocketForSubject(driveSubject);
        ws?.unsubscribeIndexStatus(driveSubject);
      } catch (e) {
        console.error(e);
      }
    };
  }

  /** Fan the payload of one `EPHEMERAL` frame out to the subscribers of
   *  its subject on the given channel map. */
  private dispatchLoroMessage<T extends (update: Uint8Array) => void>(
    map: Map<string, T[]>,
    subject: string,
    bytes: Uint8Array,
  ): void {
    const subs = map.get(subject);
    if (!subs) return;
    subs.forEach(cb => cb(bytes));
  }

  /**
   * Subscribe to Loro document sync updates for a resource.
   * Real-time CRDT synchronization — persistent changes go through commits.
   * @returns A function to unsubscribe.
   */
  public subscribeLoroSync(
    subject: string,
    callback: LoroSyncCallback,
  ): () => void {
    return this.addLoroSubscriber(
      this.loroSyncSubscribers,
      subject,
      callback,
      () => {
        if (this._serverConnected && this.isLiveSyncedSubject(subject)) {
          this.getWebSocketForSubject(subject)?.subscribeLoroSync(subject);
        }
      },
      () => {
        if (this._serverConnected && this.isLiveSyncedSubject(subject)) {
          this.getWebSocketForSubject(subject)?.unsubscribeLoroSync(subject);
        }
      },
    );
  }

  /** Broadcast a Loro document update to all peers via WebSocket.
   *  Non-persistent real-time; persistence is via commits. */
  public broadcastLoroSyncUpdate(subject: string, update: Uint8Array): void {
    this.publishPeerEphemeral(subject, update, PeerEphemeralKind.DOC);
    if (!this._serverConnected) return;
    if (!this.isLiveSyncedSubject(subject)) return;
    this.getWebSocketForSubject(subject)?.sendLoroSyncUpdate(subject, update);
  }

  /** Subscribe to Loro ephemeral updates (cursors, presence). */
  public subscribeLoroEphemeral(
    subject: string,
    callback: LoroEphemeralCallback,
  ): () => void {
    return this.addLoroSubscriber(
      this.loroEphemeralSubscribers,
      subject,
      callback,
    );
  }

  /** Broadcast a Loro ephemeral update (cursors, presence) to peers. */
  public broadcastLoroEphemeralUpdate(
    subject: string,
    update: Uint8Array,
  ): void {
    this.publishPeerEphemeral(subject, update, PeerEphemeralKind.LORO);
    if (!this._serverConnected) return;
    if (!this.isLiveSyncedSubject(subject)) return;
    this.getWebSocketForSubject(subject)?.sendLoroEphemeralUpdate(
      subject,
      update,
    );
  }

  // === Drive presence (ephemeral, issue #1229) ===

  /** Get (or lazily create) the presence manager for a drive. The manager
   *  owns the drive's shared Loro EphemeralStore and the `PRESENCE_*`
   *  websocket subscription. One instance per drive for the store's
   *  lifetime: consumers memoize it across renders, so replacing the
   *  instance would leave them writing to a dead manager (its transport
   *  still shuts down while unobserved — see `subscribe`). */
  public getPresence(drive: string): DrivePresenceManager {
    let manager = this.presenceManagers.get(drive);

    if (!manager) {
      manager = new DrivePresenceManager(this, drive);
      this.presenceManagers.set(drive, manager);
    }

    return manager;
  }

  /**
   * The presence channel for viewing `subject`, when it isn't the drive's:
   * the nearest resource at or above it that carries its own `read` list.
   * That is what an invite or a share writes to, so it is where someone given
   * this one thing out of a drive they can't open can meet the people who
   * can. Host and guest compute it from the same resource data, so they land
   * in the same channel. `undefined` means the drive's channel covers it.
   * Only walks resources already loaded; a parent that isn't is the top.
   */
  public presenceScope(subject: string): string | undefined {
    let current = this.resources.get(this.normalizeSubject(subject));

    for (let depth = 0; current && depth < 32; depth++) {
      if (current.error || current.loading) return undefined;
      if (current.hasClasses(server.classes.drive)) return undefined;

      const readers = current.get(core.properties.read);

      if (Array.isArray(readers) && readers.length > 0) {
        return current.subject;
      }

      const parent = current.get(core.properties.parent);

      if (typeof parent !== 'string') return undefined;

      current = this.resources.get(this.normalizeSubject(parent));
    }

    return undefined;
  }

  /** Subscribe to raw presence payloads for a drive. Transport-level —
   *  use `getPresence(drive)` for the decoded presence list. */
  public subscribePresenceUpdates(
    drive: string,
    callback: PresenceCallback,
  ): () => void {
    return this.addLoroSubscriber(
      this.presenceSubscribers,
      drive,
      callback,
      () => {
        if (this._serverConnected && this.isLiveSyncedDrive(drive)) {
          this.presenceWebSocket(drive)?.subscribePresence(drive);
        }
      },
      () => {
        if (this._serverConnected && this.isLiveSyncedDrive(drive)) {
          this.presenceWebSocket(drive)?.unsubscribePresence(drive);
        }
      },
    );
  }

  /**
   * Hear every change to this session's own presence entry on any drive, as
   * it is written (before it reaches a transport). For a host that carries the
   * entry itself instead of the websocket (the Flutter embed). `undefined`
   * means the entry was withdrawn.
   */
  public onLocalPresence(callback: LocalPresenceListener): () => void {
    this.localPresenceListeners.add(callback);

    return () => {
      this.localPresenceListeners.delete(callback);
    };
  }

  /** @internal A presence manager wrote its local entry. */
  public __localPresenceChanged(
    drive: string,
    entry: PresenceEntry | undefined,
  ): void {
    for (const listener of this.localPresenceListeners) {
      try {
        listener(drive, entry);
      } catch (e) {
        console.error('[Presence] local listener threw:', e);
      }
    }
  }

  /** Broadcast raw presence bytes (Loro EphemeralStore update) to a
   *  drive's presence subscribers. */
  public broadcastPresenceUpdate(drive: string, update: Uint8Array): void {
    this.publishPeerEphemeral(drive, update, PeerEphemeralKind.PRESENCE);
    if (!this._serverConnected) return;
    // Unhosted drives and foreign-origin HTTP drives have no live
    // peers on the home websocket.
    if (!this.isLiveSyncedDrive(drive)) return;
    this.presenceWebSocket(drive)?.sendPresenceUpdate(drive, update);
  }

  private presenceWebSocket(drive: string): WSClient | undefined {
    return this.getDefaultWebSocket() ?? this.getWebSocketForSubject(drive);
  }

  public getPresenceSubjects(): string[] {
    return Array.from(this.presenceSubscribers.keys());
  }

  /** @internal An `EPHEMERAL` frame of kind `PRESENCE` for `drive`. */
  public __handlePresenceMessage(drive: string, update: Uint8Array): void {
    this.dispatchLoroMessage(this.presenceSubscribers, drive, update);
  }

  /** @internal Re-announce local presence after a websocket (re)connect:
   *  the new connection's server-side cache starts empty. */
  public __rebroadcastPresence(): void {
    for (const manager of this.presenceManagers.values()) {
      manager.rebroadcast();
    }
  }

  public getLoroSyncSubjects(): string[] {
    return Array.from(this.loroSyncSubscribers.keys());
  }

  /** @internal An `EPHEMERAL` frame of kind `DOC`: an edit in progress. */
  public __handleLoroSyncMessage(subject: string, update: Uint8Array): void {
    this.dispatchLoroMessage(this.loroSyncSubscribers, subject, update);
  }

  /** @internal An `EPHEMERAL` frame of kind `LORO`: cursors. */
  public __handleLoroEphemeralMessage(
    subject: string,
    update: Uint8Array,
  ): void {
    this.dispatchLoroMessage(this.loroEphemeralSubscribers, subject, update);
  }

  /** Unregisters the callback (see `subscribe()`) */
  public unsubscribe(subject: string, callback: ResourceCallback): void {
    if (subject === undefined) return;
    const normalized = this.normalizeSubject(subject);
    const subs = this.subscribers.get(normalized);
    if (!subs) return;
    const filtered = subs.filter(cb => cb !== callback);
    if (filtered.length === 0) {
      this.subscribers.delete(normalized);
      this.getWebSocketForSubject(normalized)?.unsubscribeAgentProfile(
        normalized,
      );
    } else this.subscribers.set(normalized, filtered);
  }

  /**
   * Notifies listeners registered with `on(StoreEvents.Indexing, drive, ...)`.
   * Used when a websocket `INDEX_STATUS` message is received.
   */
  public __notifyIndexingStatus(drive: string, indexing: boolean): void {
    const set = this.vectorIndexingSubscribers.get(drive);

    if (!set) {
      return;
    }

    for (const cb of set) {
      try {
        cb(indexing);
      } catch (e) {
        console.error(e);
      }
    }
  }

  public on(
    event: StoreEvents.Indexing,
    drive: string,
    callback: IndexingStatusCallback,
  ): () => void;
  public on<T extends Exclude<StoreEvents, StoreEvents.Indexing>>(
    event: T,
    callback: StoreEventHandlers[T],
  ): () => void;
  public on(
    event: StoreEvents,
    arg2: string | StoreEventHandlers[StoreEvents],
    arg3?: IndexingStatusCallback,
  ): () => void {
    if (event === StoreEvents.Indexing && typeof arg2 === 'string' && arg3) {
      const drive = arg2;
      const callback = arg3;
      let set = this.vectorIndexingSubscribers.get(drive);

      if (!set) {
        set = new Set();
        this.vectorIndexingSubscribers.set(drive, set);
      }

      set.add(callback);

      return () => {
        set!.delete(callback);

        if (set!.size === 0) {
          this.vectorIndexingSubscribers.delete(drive);
        }
      };
    }

    return this.eventManager.register(
      event as StoreEvents,
      arg2 as StoreEventHandlers[StoreEvents],
    );
  }

  /** Tell subscribers the status changed, for state `getSyncStatus` derives
   *  from resources (a save finishing) that the store holds no event for. */
  public emitSyncStatus(): void {
    this.eventManager.emit(StoreEvents.SyncStatusChanged, this.getSyncStatus());
  }

  private pushCommitLog(
    entry: Omit<CommitLogEntry, 'id'>,
    loroUpdate?: Uint8Array,
  ): void {
    // Dedup by commitId so a `pending` entry transitions in place to `sent` /
    // `failed` once the push resolves, rather than producing two rows for the
    // same commit. Incoming commits without an outgoing pending counterpart
    // simply prepend.
    const existingIdx = entry.commitId
      ? this._commitLog.findIndex(e => e.commitId === entry.commitId)
      : -1;

    if (existingIdx >= 0) {
      // Status transition for an already-logged commit: keep its id (and so
      // its update bytes) and move it to the top so users see fresh status
      // changes first.
      const prior = this._commitLog[existingIdx];
      const merged: CommitLogEntry = { ...prior, ...entry };
      this._commitLog = [
        merged,
        ...this._commitLog.slice(0, existingIdx),
        ...this._commitLog.slice(existingIdx + 1),
      ];
    } else {
      const id = ulid();
      if (loroUpdate) this._commitLogUpdates.set(id, loroUpdate);
      this._commitLog = [{ ...entry, id }, ...this._commitLog];

      for (const dropped of this._commitLog.splice(50)) {
        this._commitLogUpdates.delete(dropped.id);
        this._commitLogSummaries.delete(dropped.id);
      }
    }

    this.eventManager.emit(StoreEvents.CommitLogChanged, this.getCommitLog());
  }

  /** Build a commit-log entry with the fields shared across every
   *  status / direction (subject, signer, prev, derived commitId,
   *  flags, summary). Per-status extras (server-supplied commitId,
   *  error message) come in via `extras`. */
  private buildCommitLogEntry(
    commit: Commit,
    direction: 'incoming' | 'outgoing',
    status: CommitLogEntry['status'],
    extras: { commitId?: string; error?: string } = {},
  ): Omit<CommitLogEntry, 'id'> {
    return {
      timestamp: Date.now(),
      direction,
      status,
      subject: commit.subject,
      signer: commit.signer,
      previousCommit: commit.previousCommit,
      commitId:
        extras.commitId ??
        (commit.signature ? commitSubject(commit.signature) : undefined),
      hasLoroUpdate: !!commit.loroUpdate,
      destroy: !!commit.destroy,
      summary: this.summarizeCommit(commit),
      ...(extras.error !== undefined ? { error: extras.error } : {}),
    };
  }

  /**
   * Records a locally-signed but not-yet-pushed commit as `pending` in the
   * commit log. When the push resolves, {@link postCommit} reuses the same
   * `commitId` so the entry transitions in place to `sent` or `failed`.
   */
  public logPendingCommit(commit: Commit): void {
    this.pushCommitLog(
      this.buildCommitLogEntry(commit, 'outgoing', 'pending'),
      commit.loroUpdate,
    );
  }

  /** @internal Settle a commit that will never be POSTed (unhosted
   *  drives sign locally). Transitions the `pending`
   *  entry `logPendingCommit` created so the Sync page doesn't show it
   *  as queued forever. */
  private peerListeners = new Set<
    (subject: string, frame: Uint8Array) => void
  >();

  public subscribePeerFrames(
    listener: (subject: string, frame: Uint8Array) => void,
  ): () => void {
    this.peerListeners.add(listener);

    return () => {
      this.peerListeners.delete(listener);
    };
  }

  public async destroyLocalResource(commit: Commit): Promise<void> {
    if (!this.clientDb)
      throw new Error('Local storage is required to delete this resource');
    await this.clientDb.applyPeerCommit(
      serializePeerCommit({ ...commit }, true),
    );
    this.publishPeerCommit(commit);
    this.removeResource(commit.subject, true, commit.createdAt);
  }

  public publishPeerCommit(commit: Commit): void {
    const frame = encodePeerCommit(0, serializePeerCommit({ ...commit }, true));
    for (const listener of this.peerListeners) listener(commit.subject, frame);
  }

  public receivePeerEphemeral(frame: Uint8Array): void {
    const message = decodePeerEphemeral(frame.subarray(1));
    if (!message) return;
    const map =
      message.kind === PeerEphemeralKind.DOC
        ? this.loroSyncSubscribers
        : message.kind === PeerEphemeralKind.PRESENCE
          ? this.presenceSubscribers
          : this.loroEphemeralSubscribers;
    this.dispatchLoroMessage(map, message.subject, message.payload);
  }

  private publishPeerEphemeral(
    subject: string,
    update: Uint8Array,
    kind: number,
  ): void {
    const agent = this.getAgent()?.subject;
    if (!agent) return;
    const frame = encodePeerEphemeral(kind, subject, agent, update);
    for (const listener of this.peerListeners) listener(subject, frame);
  }

  public logUnhostedCommitSettled(commit: Commit): void {
    this.pushCommitLog(
      this.buildCommitLogEntry(commit, 'outgoing', 'sent'),
      commit.loroUpdate,
    );
  }

  private summarizeCommit(commit: Commit): string {
    const parts: string[] = [];

    if (commit.destroy) {
      parts.push('destroy');
    } else if (commit.isGenesis) {
      parts.push('created');
    } else {
      parts.push('updated');
    }

    if (commit.loroUpdate) {
      parts.push('(loro)');
    }

    return parts.join(' ');
  }

  /**
   * The properties a logged commit changed, computed when asked (the Sync
   * page) rather than on every save. The commit's `loroUpdate` is a delta, so
   * it is applied on top of the resource's own state at the version the delta
   * starts from (a fork of the live Loro doc), and the two are compared. A
   * genesis starts from an empty doc, so every property shows as `changed`.
   * Returns `undefined` when there is nothing to diff: no update bytes, the
   * resource is no longer loaded, or its history no longer reaches back that
   * far.
   */
  public getCommitPropertySummaries(
    entry: CommitLogEntry,
  ): CommitLogPropertySummary[] | undefined {
    if (this._commitLogSummaries.has(entry.id)) {
      return this._commitLogSummaries.get(entry.id);
    }

    const update = this._commitLogUpdates.get(entry.id);
    // Before Loro loads there is no answer yet, so do not remember one.
    if (!update || !LoroLoader.isLoaded()) return undefined;
    const summaries = this.diffCommitProperties(entry.subject, update);
    this._commitLogSummaries.set(entry.id, summaries);

    return summaries;
  }

  private diffCommitProperties(
    subject: string,
    update: Uint8Array,
  ): CommitLogPropertySummary[] | undefined {
    try {
      const start = LoroLoader.Loro.decodeImportBlobMeta(
        update,
        false,
      ).partialStartVersionVector;
      let prior: Uint8Array | undefined;

      if (start.length() > 0) {
        const doc = this.resources.get(subject)?.getLoroDoc();
        if (!doc) return undefined;
        prior = doc
          .forkAt(doc.vvToFrontiers(start))
          .export({ mode: 'snapshot' });
      }

      const entriesOf = (resource: Resource): Map<string, JSONValue> => {
        const map = new Map<string, JSONValue>();

        for (const [prop, value] of resource.getEntries()) {
          if (
            prop === commits.properties.loroUpdate ||
            prop === commits.properties.lastCommit
          ) {
            continue;
          }

          map.set(prop, value as JSONValue);
        }

        return map;
      };

      const acc = new Resource(subject);
      if (prior) acc.importLoroUpdate(prior);
      const priorEntries = entriesOf(acc);
      acc.importLoroUpdate(update);
      const currentEntries = entriesOf(acc);
      const summaries: CommitLogPropertySummary[] = [];

      for (const [prop, value] of currentEntries) {
        if (!commitLogValuesEqual(priorEntries.get(prop), value)) {
          summaries.push({ property: prop, value, changeType: 'changed' });
        }
      }

      for (const [prop] of priorEntries) {
        if (!currentEntries.has(prop)) {
          summaries.push({
            property: prop,
            value: null as unknown as JSONValue,
            changeType: 'removed',
          });
        }
      }

      return summaries.length > 0 ? summaries.slice(0, 20) : undefined;
    } catch (e) {
      console.warn('[getCommitPropertySummaries] failed:', e);

      return undefined;
    }
  }

  /**
   * If the resource carries a `blob` reference, push the locally-stored bytes
   * to the same server as its signed commit, even in a multi-node app.
   *
   * No-op if there's no clientDb (HTTP `/upload` already wrote the bytes
   * server-side) or no local copy of the bytes.
   *
   * Called from the outbox drain on every successful commit post, so the
   * bytes get sent both on initial save AND after `syncDirtyResources`
   * flushes commits that were queued while offline.
   */
  public async maybePushBlobForResource(
    resource: Resource,
    origin = this.serverForSubject(resource.subject),
  ): Promise<void> {
    const db = this.getClientDb();
    if (!db || this.commitTransport || !this.hasServer) return;
    const agent = this.getAgent();
    const current = () =>
      db === this.getClientDb() &&
      agent === this.getAgent() &&
      !this.commitTransport &&
      origin === this.serverForSubject(resource.subject) &&
      !this.heldRoute(resource.subject);
    if (!current()) return;

    const blobValue = resource.get(BLOB);
    if (typeof blobValue !== 'string') return;
    if (!isBlobSubject(blobValue)) return;
    const hashHex = blobValue.replace(/^(atomic:blob:|did:ad:blob:)/, '');

    let hashBytes: Uint8Array;

    try {
      hashBytes = hexToBytes(hashHex);
    } catch {
      return;
    }

    if (hashBytes.length !== 32) return;

    const ensureCurrent = () => {
      if (!current())
        throw new RequestCancelledError(
          'The upload destination changed. The file stays on this device.',
        );
    };

    const bytes = await db.getBlob(hashBytes);

    if (!bytes) {
      // In chunks, nothing is stored under the hash of the whole. Ask before
      // sending each: an edit changes few of them, and a retry after a refusal
      // or a rate limit goes on where it stopped.
      const delivered = `${origin} ${hashHex}`;
      const chunks = chunkHashes(resource.get(CHUNKS));
      if (!chunks || this.deliveredFiles.has(delivered)) return;
      let complete = true;

      for (const chunk of new Set(chunks)) {
        const part = await db.getBlob(hexToBytes(chunk));
        complete &&= !!part;
        if (!part) continue;
        ensureCurrent();
        if (await this.client.hasBlob(origin, chunk)) continue;
        ensureCurrent();
        await this.client.putBlob(origin, chunk, part);
      }

      if (complete) this.deliveredFiles.add(delivered);

      return;
    }

    // HTTP PUT is the source of truth for blob delivery. Storage is content-
    // addressed and idempotent, so re-posting is a no-op. The WS BLOB_RESPONSE
    // path can drop frames when the connection closes mid-flight (e.g. server
    // heartbeat timeout right after `send()`), leaving the bytes "sent" from
    // the client's POV but never landing on the server. Subsequent commits
    // that depend on the blob (Plugin install reading the zip) then fail
    // server-side. Use the durable HTTP path; awaiting completion serializes
    // it with downstream commits.
    ensureCurrent();
    await this.client.putBlob(origin, hashHex, bytes);
  }

  /**
   * Uploads files. The bytes are hashed (BLAKE3), stored in the local blob
   * store, and a `File` resource is created and committed through the normal
   * sync pipeline. The peer (server or another client) receives the resource
   * via Loro sync, sees the BLAKE3 hash, and pulls the bytes via the
   * BLOB_REQUEST/RESPONSE frames. Same path online or offline.
   */
  public async uploadFiles(
    files: FileOrFileLike[],
    parent: string,
    opts: { optimistic?: boolean } = {},
  ): Promise<string[]> {
    const agent = this.getAgent();

    if (!agent) {
      throw Error('No agent set, cannot upload files');
    }

    // No local blob store — fall back to multipart POST `/upload`. The
    // server hashes, stores in Tree::Blobs, and creates the File resource
    // for us. Works in any browser (and Node) without WASM. The local-first
    // path below is preferable for offline support, but it's a hard
    // requirement only when ClientDb is attached.
    const origin = this.serverForSubject(parent);
    const db = this.clientDb;

    const ensureCurrent = () => {
      if (
        agent !== this.getAgent() ||
        db !== this.clientDb ||
        origin !== this.serverForSubject(parent)
      )
        throw new RequestCancelledError(
          'The account or server changed during upload.',
        );
    };

    if (!db) {
      if (!this.hasServer || this.commitTransport || this.heldRoute(parent))
        throw new Error(
          'Local storage is required to upload files for this drive.',
        );
      const resources = await this.client.uploadFiles(
        files,
        origin,
        agent,
        parent,
      );
      ensureCurrent();
      for (const r of resources) this.addResource(r);
      const subjects: string[] = [];

      for (const r of resources) {
        await this.notifyResourceManuallyCreated(r);
        subjects.push(r.subject);
      }

      return subjects;
    }

    const createdSubjects: string[] = [];
    const agentForDid = this.getAgent()!.subject;
    const useDid = !!agentForDid && isAgentSubject(agentForDid);

    for (const file of files) {
      const blob = 'blob' in file ? file.blob : file;
      const name = file.name;
      const data = new Uint8Array(await blob.arrayBuffer());
      const hashBytes = await db.blake3Hash(data);
      const hash = bytesToHex(hashBytes);

      await db.putBlob(hashBytes, data);
      ensureCurrent();

      const driveVal = await this.driveForChildOf(parent);

      // Mint the cert-based DID up front (like `newResource`), so the upload
      // carries its real `did:ad:` from creation — no `_new:` placeholder.
      let genesisCertB64: string | undefined;
      let newSubject: string;

      if (useDid) {
        const minted = await this.mintCertDid(parent, driveVal ?? '');
        newSubject = minted.did;
        genesisCertB64 = minted.certB64;
      } else {
        newSubject = this.createHTTPSubject(parent);
      }

      ensureCurrent();
      const resource = this.getResourceLoading(newSubject, {
        newResource: true,
      });

      if (genesisCertB64) {
        await resource.set(
          'https://atomicdata.dev/properties/genesis',
          genesisCertB64,
          false,
        );
        if (driveVal) await resource.set(DRIVE_PROP, driveVal, false);
      }

      // All values are produced from trusted code (hashes, fixed property
      // URLs). Skip validation — it would otherwise fetch each property's
      // definition over HTTP, which fails for new properties not yet on
      // atomicdata.dev (e.g. blob).
      await resource.set(core.properties.isA, [server.classes.file], false);
      await resource.set(core.properties.parent, parent, false);
      await resource.set(server.properties.filename, name, false);
      await resource.set(server.properties.filesize, blob.size, false);
      await resource.set(server.properties.mimetype, blob.type, false);
      await resource.set(INTERNAL_ID, hash, false);
      await resource.set(BLOB, blobSubject(hash), false);
      // Required by `File`, and synced to other devices. Without a server
      // (`noServer`) it is only the path, as in `host::files` of `atomic_lib`:
      // the URL this store was made with then names nothing.
      await resource.set(
        server.properties.downloadUrl,
        `${this.noServer ? '' : this.getServerUrl()}/download/files/${hash}`,
        false,
      );

      // Sign the genesis commit locally (its subject is already the cert DID,
      // so `signChanges` derives nothing), then STASH it on the resource —
      // mirrors `Store.newResource`. `save()` below moves the stashed genesis
      // into the outbox and drains it. (Stashing rather than enqueuing here
      // means a never-saved upload is never POSTed; here we always `save()`,
      // but the genesis MUST be stashed or `save()` has nothing to POST —
      // `signChanges` builds the genesis flag into the returned commit only,
      // so the genesis would otherwise be silently dropped.)
      if (useDid) {
        const genesis = await resource.signChanges(this.getAgent()!);
        resource.stashGenesis(genesis);
      }

      ensureCurrent();

      if (opts.optimistic) {
        // The bytes are local, so the caller can show the file now. A failed
        // sync is toasted, never swallowed.
        void resource.save().catch(e => this.notifyError(e));
      } else {
        await resource.save();
      }

      // The blob bytes are pushed to the server from the outbox drain
      // (via `Store.maybePushBlobForResource`) — that path covers both the
      // online-save case here AND the offline → reconnect retry path, where
      // `syncDirtyResources` flushes the queued commits and the same hook
      // fires after the deferred push lands.
      await this.notifyResourceManuallyCreated(resource);
      createdSubjects.push(resource.subject);
    }

    return createdSubjects;
  }

  /**
   * @Internal
   * The server's write-load hint (`pace_ms` of a `COMMIT_OK`, or the
   * `X-Atomic-Pace-Ms` header): the outbox spaces the commits of one
   * resource at least that far apart, so each carries more edits.
   */
  public reportServerPace(paceMs: number): void {
    this.outbox.setServerPace(paceMs);
  }

  /** Posts a Commit to some endpoint. Returns the Commit created by the server. */
  public async postCommit(commit: Commit, endpoint: string): Promise<Commit> {
    const close = perfSpan('store.postCommit', {
      genesis: !!commit.isGenesis,
    });

    try {
      const created = await this.sendCommit(commit, endpoint);
      this.outbox.noteCommitted(commit.subject);
      close('ok');
      this.pushCommitLog(
        this.buildCommitLogEntry(commit, 'outgoing', 'sent', {
          commitId: commitIdOf(created),
        }),
        commit.loroUpdate,
      );

      return created;
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : String(e);
      close({ err: errMsg });
      // Pass the error through `extras.error`; the derived commitId in
      // `buildCommitLogEntry` matches the prior `pending` entry so it
      // transitions in place rather than producing a second row.
      this.pushCommitLog(
        this.buildCommitLogEntry(commit, 'outgoing', 'failed', {
          error: errMsg,
        }),
        commit.loroUpdate,
      );
      throw e;
    }
  }

  /**
   * Prefer the WebSocket transport when the matching origin's WS is open and
   * authenticated; fall back to HTTP `client.postCommit` otherwise. The WS
   * round-trip lets the server tag the resulting `DbEvent`s with the
   * originating connection id and suppress broadcasting them back — closes
   * the "client gets its own commit as a subscription push" echo. HTTP
   * commits still work; they just always reach every subscriber.
   */
  private async sendCommit(commit: Commit, endpoint: string): Promise<Commit> {
    if (this.commitTransport) return this.commitTransport(commit);

    const ws = this.getWebSocketForEndpoint(endpoint);

    // While a drive pull streams to this socket, its COMMIT_OK would arrive
    // behind the last chunk: the request timed out after 10 s and the commit
    // was posted a second time over HTTP. Post it over HTTP at once instead.
    if (ws && ws.readyState === WebSocket.OPEN && !ws.receivingPull) {
      try {
        return await ws.postCommit(commit);
      } catch (e) {
        if (e instanceof RequestCancelledError) throw e;
        // A server refusal is an answer, not a broken transport. Retrying the
        // same rejected commit over HTTP only duplicates the failed write.
        const message = e instanceof Error ? e.message : String(e);
        const code = e instanceof AtomicError ? e.code : undefined;

        if (
          isUnrecoverableCommitError(message, code) ||
          isPendingDepsRefusal(message, code) ||
          isTerminalCommitError(message, code) ||
          (commit.destroy && isSettledDestroyRefusal(message, code))
        ) {
          throw e;
        }

        // "Busy, come back later" is an answer too. HTTP would hit the same
        // overloaded node, so the outbox waits instead.
        if (e instanceof AtomicError && e.retryAfterMs !== undefined) {
          throw e;
        }

        // Fall through to HTTP — a broken WS shouldn't block saves while
        // the reconnect timer is still backing off. The WS error already
        // surfaced in console; the HTTP path will produce its own.
        console.warn('[Store.postCommit] WS path failed, using HTTP:', e);
      }
    }

    return this.client.postCommit(commit, endpoint);
  }

  private getWebSocketForEndpoint(endpoint: string): WSClient | undefined {
    try {
      const origin = new URL(endpoint).origin;

      return this.webSockets.get(origin);
    } catch {
      return this.getDefaultWebSocket();
    }
  }

  /**
   * Returns the ancestry of a resource, starting with the resource itself.
   */
  public async getResourceAncestry(resource: Resource): Promise<string[]> {
    const ancestry: string[] = [resource.subject];

    let lastAncestor: string = resource.get(core.properties.parent) as string;

    if (lastAncestor) {
      ancestry.push(lastAncestor);
    }

    while (lastAncestor) {
      const lastResource = await this.getResource(lastAncestor);

      if (lastResource) {
        lastAncestor = lastResource.get(core.properties.parent) as string;

        if (lastAncestor === undefined) {
          break;
        }

        if (ancestry.includes(lastAncestor)) {
          throw new Error(
            `Resource ${resource.subject} ancestry is cyclical. ${lastAncestor} is already in the ancestry}`,
          );
        }

        ancestry.push(lastAncestor);
      }
    }

    return ancestry;
  }

  /**
   * Returns a list of resources currently in the store which pass the given filter function.
   * This is a client-side filter, and does not query the server.
   */
  public clientSideQuery(filter: (resource: Resource) => boolean): Resource[] {
    return Array.from(this.resources.values()).filter(filter);
  }

  /**
   * @Internal
   * Add the resource to a batch that is saved when the parent is saved. Only gets saved when the parent is new.
   */
  public batchResource(subject: string) {
    const resource = this._resources.get(subject);

    if (!resource) {
      throw new Error(
        `Resource ${subject} can not be saved because it is not in the store.`,
      );
    }

    const parent = resource.get(core.properties.parent);

    if (parent === undefined) {
      throw new Error(
        `Resource ${subject} can not be added to a batch because it's missing a parent.`,
      );
    }

    if (!this.batchedResources.has(parent)) {
      this.batchedResources.set(parent, new Set([subject]));
    } else {
      this.batchedResources.get(parent)!.add(subject);
    }
  }

  /**
   * @Internal
   * Saves all resources that are in a batch for a parent.
   */
  public async saveBatchForParent(subject: string) {
    const subjects = this.batchedResources.get(subject);

    if (!subjects) return;

    // Claim the batch before children recursively drain their own saves.
    this.batchedResources.delete(subject);

    try {
      for (const resourceSubject of subjects) {
        const resource = this._resources.get(resourceSubject);
        await resource?.save();
        subjects.delete(resourceSubject);
      }
    } catch (error) {
      this.batchedResources.set(
        subject,
        new Set([...subjects, ...(this.batchedResources.get(subject) ?? [])]),
      );
      throw error;
    }
  }

  public async importJsonAD(
    jsonADString: string,
    options: ImportJsonADOptions,
  ): Promise<void> {
    const url = new URL(endpoints.import, this.serverUrl);
    url.searchParams.set('parent', options.parent);
    url.searchParams.set(
      'overwrite-outside',
      options.overwriteOutside ? 'true' : 'false',
    );

    const result = await this.postToServer(url.toString(), jsonADString);

    if (result.error) {
      throw result.error;
    }
  }

  /**
   * Make sure the given tree of resources are available in the store.
   * This is useful in situations where you need certain resources to be available before rendering a page.
   * For example when rendering on a server that does not wait for resources to be fully available.
   *
   * **Example**:
   * ```ts
   * await store.preloadResourceTree('https://my-website.com', {
   *  [myWebsite.properties.projects]: {
   *    [myWebsite.properties.collaborators]: {
   *      [core.properties.image]: true,
   *    },
   *    [core.properties.image]: true,
   *  },
   * });
   * ```
   */
  public async preloadResourceTree(
    subject: string,
    treeTemplate: ResourceTreeTemplate,
  ): Promise<void> {
    const loadResourceTreeInner = async (
      resource: Resource,
      tree: ResourceTreeTemplate,
    ) => {
      const promises: Promise<unknown>[] = [];

      for (const [property, branch] of Object.entries(tree)) {
        await this.getResource(property);
        const values = normalizeToArray(resource.get(property));
        const resources = await Promise.all(
          values.map(value => this.getResource(value)),
        );

        if (typeof branch === 'boolean') {
          continue;
        }

        for (const res of resources) {
          promises.push(loadResourceTreeInner(res, branch));
        }
      }

      return Promise.allSettled(promises.flat());
    };

    try {
      const resource = await this.getResource(subject);
      await loadResourceTreeInner(resource, treeTemplate);
    } catch (error) {
      // Preloading is optional work for a page that may already be leaving.
      // Keep real fetch failures visible, but stop a cancelled traversal.
      if (!(error instanceof RequestCancelledError)) throw error;
    }
  }

  /** Creates a random HTTP subject under the given parent URL. */
  private createHTTPSubject(parentSubject: string): string {
    return `${parentSubject}/${this.randomPart()}`;
  }

  private randomPart(): string {
    return ulid().toLowerCase();
  }

  private async findAvailableSubject(
    path: string,
    parent: string,
    firstTry = true,
  ): Promise<string> {
    let url = new URL(`${parent}/${path}`).toString();

    if (!firstTry) {
      const randomPart = this.randomPart();
      url += `-${randomPart}`;
    }

    const taken = await this.checkSubjectTaken(url);

    if (taken) {
      return this.findAvailableSubject(path, parent, false);
    }

    return url;
  }

  /** Immutable read status and a stable mutation handle, replaced on notify. */
  private snapshots = new WeakMap<Resource, ResourceSnapshot>();

  /** Subject → the last state written to the local DB: which database, a
   *  content stamp, and the write itself. While the write is in flight it also
   *  holds the exact bytes, so a durable caller can match on content rather
   *  than on the stamp. Entries are dropped by `removeResource` and by a
   *  failed write. */
  private lastPersisted = new Map<string, PersistedState>();

  /**
   * Write `row` for `subject` to `db`, unless that state is already written or
   * being written there, in which case this returns that write.
   * `addResource` and `Resource.persistToClientDb` both go through here, so an
   * online save that the drain already persisted does not write the same row
   * (an index rebuild plus an fsync, ~9ms) a second time.
   *
   * Deliberately a content stamp rather than `lastCommit`: local edits and
   * merges change state without advancing it, and the stamp covers the Loro
   * snapshot so a CRDT-only change still writes. A stamp collision would skip
   * one cache write, which the server copy repairs. `exact` callers cannot
   * afford that (an offline edit has no server copy), so they only reuse a
   * write that is still in flight with byte-identical content.
   *
   * @internal
   */
  public persistState(
    db: StoreDatabase,
    subject: string,
    row: ClientDbRow,
    {
      exact = false,
      outbox,
    }: {
      exact?: boolean;
      /** Outbox rows to write in the same worker message and flush. A write
       *  carrying them is never skipped as a duplicate. */
      outbox?: ClientDbOutboxWrite;
    } = {},
  ): Promise<void> {
    const stamp = hashPersistedState(row);
    const last = this.lastPersisted.get(subject);

    // A replacement discards history even when the bytes match the last
    // merge. Always send it, and keep subsequent merges independent of it.
    const replace = row.kind === 'loro' && !!row.replace;

    if (
      !replace &&
      !outbox &&
      last &&
      !last.replace &&
      last.db === db &&
      last.stamp === stamp
    ) {
      if (!exact) return last.done;

      if (last.inFlight && sameRow(last.inFlight, row)) {
        return last.done;
      }
    }

    const entry: PersistedState = {
      db,
      stamp,
      replace,
      done: Promise.resolve(),
      inFlight: row,
    };
    entry.done = (
      row.kind === 'loro'
        ? row.replace
          ? db.putLoroSnapshot(
              subject,
              row.snapshot,
              row.lastCommit,
              outbox,
              true,
            )
          : db.putLoroSnapshot(subject, row.snapshot, row.lastCommit, outbox)
        : db.putResourceWithSnapshot(subject, row.jsonAd, row.snapshot, outbox)
    ).then(
      () => {
        entry.inFlight = undefined;
      },
      e => {
        // Failed write: forget it so the next attempt is not skipped as a
        // duplicate of a write that never landed.
        if (this.lastPersisted.get(subject) === entry) {
          this.lastPersisted.delete(subject);
        }

        throw e;
      },
    );
    this.lastPersisted.set(subject, entry);

    return entry.done;
  }

  private snapshotReadDepth = 0;

  public getResourceSnapshot(
    subject: string,
    opts: FetchOpts = {},
  ): ResourceSnapshot {
    let r: Resource;
    this.snapshotReadDepth++;

    try {
      r = this.getResourceLoading(subject, opts);
    } finally {
      this.snapshotReadDepth--;
    }

    const key = r.__internalObject;
    let snap = this.snapshots.get(key);

    if (!snap) {
      snap = captureResourceSnapshot(r);
      this.snapshots.set(key, snap);
    }

    return snap;
  }

  /**
   * Public re-notify for callers that mutated a Resource OUT OF BAND of a
   * commit / fetch and need `useSyncExternalStore` consumers to re-render —
   * specifically applying a buffered Loro snapshot once WASM finishes loading
   * (the snapshot arrived before Loro was ready). Bumps the snapshot tuple so
   * `useResource` / `useValue` re-render and observe `loading=false` + the
   * now-materialized props.
   */
  public notifyResourceUpdated(resource: Resource): void {
    void this.notify(resource);
  }

  /**
   * Resolves `true` as soon as the server WS is connected, or `false` if it
   * isn't within `timeoutMs`. Resolves immediately when already connected. Used
   * to avoid flashing an "offline" error during the brief disconnect→reconnect
   * window of a page reload.
   */
  /**
   * Resolve `true` once the store reports a live server connection, or
   * `false` after `timeoutMs`. The one implementation of a wait that used to
   * exist four times over (here, in `Collection`, and in two data-browser
   * helpers), each with its own timeout and return shape.
   */
  public waitForServerConnected(timeoutMs: number): Promise<boolean> {
    if (this._serverConnected) return Promise.resolve(true);

    return new Promise<boolean>(resolve => {
      let unsub: (() => void) | undefined;
      const timer = setTimeout(() => {
        unsub?.();
        resolve(false);
      }, timeoutMs);

      unsub = this.on(StoreEvents.ConnectionChanged, connected => {
        if (connected) {
          clearTimeout(timer);
          unsub?.();
          resolve(true);
        }
      });
    });
  }

  private bulkRefreshables = new Set<WeakRef<{ refresh(): Promise<void> }>>();

  /** Collections register here so that a bulk pull, which stores resources in
   *  the database worker without announcing each one, can tell them to ask the
   *  local database again. Held weakly: a collection nobody uses is not kept
   *  alive for it. */
  public registerBulkRefreshable(collection: {
    refresh(): Promise<void>;
  }): void {
    this.bulkRefreshables.add(new WeakRef(collection));
  }

  /** Resources were stored without a notification each (see
   *  `WSClient.applyPulledStates`): re-run the queries that are still alive. */
  public notifyBulkApplied(): void {
    for (const ref of this.bulkRefreshables) {
      const collection = ref.deref();

      if (!collection) {
        this.bulkRefreshables.delete(ref);
        continue;
      }

      collection.refresh().catch(() => undefined);
    }
  }

  /**
   * The lenses this store knows, by the properties they touch. Resources
   * derive values through them when their Loro doc is materialized (see
   * `lens.ts`). Filled as Lens resources load; `loadLenses` brings in a
   * drive's lenses.
   */
  public readonly lenses = new LensIndex();

  /**
   * Make a loaded Lens active and re-materialize the loaded resources that
   * hold one of its properties.
   *
   * It applies only when its ID matches its content and its `parent` is the
   * parent of the property it writes (`lensTo`): a lens never applies across an
   * ontology it does not own. Anything wrong just means the lens is not
   * applied; it never fails a load.
   */
  public async activateLens(resource: Resource): Promise<void> {
    try {
      const from = resource.get(core.properties.lensFrom);
      const to = resource.get(core.properties.lensTo);
      const parent = resource.get(core.properties.parent);
      const transform = readTransformValue(
        resource.get(core.properties.lensTransform),
      );

      if (
        typeof from !== 'string' ||
        typeof to !== 'string' ||
        typeof parent !== 'string' ||
        !verifyLensId(resource.subject, from, to, transform)
      ) {
        return;
      }

      const canonical = canonicalizeScheme(resource.subject);
      const existing = this.lenses.get(canonical);

      if (existing) return;

      // `lensTo` must be known to read its parent. Only content-addressed
      // properties are fetched: a lens must not make the store fetch any URL.
      const target = isPropertySubject(to)
        ? await this.getResource(to)
        : this.resources.get(canonicalizeScheme(to));
      const targetParent = target?.get(core.properties.parent);

      if (
        typeof targetParent !== 'string' ||
        canonicalizeScheme(targetParent) !== canonicalizeScheme(parent)
      ) {
        return;
      }

      this.lenses.insert({
        id: canonical,
        from: canonicalizeScheme(from),
        to: canonicalizeScheme(to),
        transform: parseTransform(transform),
        parent: canonicalizeScheme(parent),
      });

      this.rematerializeLensed(
        canonicalizeScheme(from),
        canonicalizeScheme(to),
      );
    } catch {
      // An inactive lens derives nothing; reading is unaffected.
    }
  }

  /** Re-derive the loaded resources that hold one of these properties. */
  private rematerializeLensed(...props: string[]): void {
    for (const resource of this.resources.values()) {
      if (resource.refreshDerivedValues(props)) {
        void this.notify(resource);
      }
    }
  }

  /** Lets subscribers know that a resource has been changed. */
  private async notify(resource: Resource): Promise<void> {
    // A React snapshot read may initialize a missing resource. Other mounted
    // readers must not receive a state update inside that render.
    if (this.snapshotReadDepth > 0) {
      queueMicrotask(() => void this.notify(resource));

      return;
    }

    // Bump snapshot tuple identity so `useSyncExternalStore` consumers
    // re-render. The Resource itself is mutated in place, but a fresh
    // outer `{resource}` object is `!== ` the previous one, which is
    // all `Object.is` needs.
    const key = this.normalizeSubject(resource.subject);
    this.snapshots.set(
      resource.__internalObject,
      captureResourceSnapshot(resource),
    );

    if (isLensSubject(key)) {
      void this.activateLens(resource);
    }

    this.eventManager.emit(StoreEvents.ResourceUpdated, resource);

    const callbacks = this.subscribers.get(key);
    if (!callbacks) return;
    Promise.allSettled(callbacks.map(async cb => cb(resource)));
  }
}

const normalizeToArray = (value: JSONValue): string[] => {
  if (typeof value === 'string') {
    return [value];
  }

  if (Array.isArray(value)) {
    return value as string[];
  }

  return [];
};

/**
 * A Property represents a relationship between a Subject and its Value.
 * https://atomicdata.dev/classes/Property
 */
export interface Property {
  subject: string;
  /** https://atomicdata.dev/properties/datatype */
  datatype: Datatype;
  /** https://atomicdata.dev/properties/shortname */
  shortname: string;
  /** https://atomicdata.dev/properties/description */
  description: string;
  /** https://atomicdata.dev/properties/classType */
  classType?: string;
  /** If the Property cannot be found or parsed, this will contain the error */
  error?: Error;
  /** https://atomicdata.dev/properties/isDynamic */
  isDynamic?: boolean;
  /** When the Property is still awaiting a server response */
  loading?: boolean;
  allowsOnly?: string[];
}

export interface FetchOpts {
  /** Drive that owns this read, even before the resource is cached. */
  drive?: string;
  /**
   * If this is true, incomplete resources will not be automatically fetched.
   * Incomplete resources are faster to process server-side, but they need to be
   * fetched again when all properties are needed.
   */
  allowIncomplete?: boolean;
  /** Do not fetch over WebSockets, always fetch over HTTP(S) */
  noWebSocket?: boolean;
  /**
   * If true, will not send a request to a server - it will simply create a new
   * local resource.
   */
  newResource?: boolean;
}

interface PersistedState {
  db: StoreDatabase;
  stamp: number;
  replace: boolean;
  done: Promise<void>;
  inFlight?: ClientDbRow;
}

function sameRow(a: ClientDbRow, b: ClientDbRow): boolean {
  if (a.kind !== b.kind || !bytesEqual(a.snapshot, b.snapshot)) return false;

  return a.kind === 'loro'
    ? a.lastCommit === (b as typeof a).lastCommit
    : a.jsonAd === (b as typeof a).jsonAd;
}

function bytesEqual(a?: Uint8Array, b?: Uint8Array): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;

  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }

  return true;
}

/** Whether a resource's current state belongs in the local database at all.
 *
 *  A Collection is a derived query result, not a record: a page is either
 *  assembled from `queryLocalDb` over the index or fetched from the server, and
 *  neither ever reads it back out of the local database. Writing it there costs
 *  a full index rebuild and an fsync for something nothing reads — and because
 *  collections are deliberately exempt from `addResource`'s `lastCommit` skip,
 *  they are re-added (and so re-written) on every refresh. Building one table
 *  from a template wrote a single collection page seven times.
 *
 *  The rest are placeholders or half-formed state: those are persisted by the
 *  save path once they are real. */
function isPersistableState(resource: Resource): boolean {
  return (
    !resource.hasClasses(collections.classes.collection) &&
    !resource.loading &&
    !resource.new &&
    !resource.hasPendingCommits &&
    !resource.get(core.properties.incomplete)
  );
}

/**
 * Cheap 53-bit content stamp over exactly what a local-DB write persists: the
 * row (its JSON-AD or `lastCommit`) and the Loro snapshot. Used only to skip
 * re-writing state identical to the last write for that subject (see `addResource`), so the cost has to
 * stay far below the ~9ms write it saves — this is two xor-multiply passes over
 * a few KB, i.e. microseconds.
 *
 * Not a security hash. The failure mode of a collision is one skipped cache
 * write, repaired by the next real change or by re-fetching from the server.
 */
function hashPersistedState(row: ClientDbRow): number {
  const { snapshot } = row;
  // The text the stamp covers besides the snapshot: the whole row for a
  // JSON-AD write, the one side value for a Loro write.
  const text = row.kind === 'jsonAd' ? row.jsonAd : (row.lastCommit ?? '');
  let h1 = row.kind === 'jsonAd' ? 0xdeadbeef : 0x5bd1e995;
  let h2 = 0x41c6ce57;

  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }

  if (snapshot) {
    // Length first, so two snapshots differing only in trailing bytes can't
    // land on the same stamp through the byte loop alone.
    h1 = Math.imul(h1 ^ snapshot.byteLength, 2654435761);

    for (let i = 0; i < snapshot.length; i++) {
      const b = snapshot[i];
      h1 = Math.imul(h1 ^ b, 2654435761);
      h2 = Math.imul(h2 ^ b, 1597334677);
    }
  }

  h1 =
    Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^
    Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 =
    Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^
    Math.imul(h1 ^ (h1 >>> 13), 3266489909);

  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/** Captured scalar read state; `resource` remains the live mutation handle. */
export interface ResourceSnapshot<C extends OptionalClass = UnknownClass> {
  readonly resource: Resource<C>;
  readonly readState: ResourceReadState;
  readonly ready: boolean;
  readonly loading: boolean;
  readonly error: Error | undefined;
}

function captureResourceSnapshot(resource: Resource): ResourceSnapshot {
  return Object.freeze({
    resource: resource.__internalObject,
    readState: resource.readState,
    ready: resource.isReady(),
    loading: resource.loading,
    error: resource.error,
  });
}

/** A Table's name as a CSV filename: `Lab results` → `Lab-results.csv`,
 *  without the characters file systems refuse (what the server's `/export`
 *  does with `sanitize_filename`). */
export function csvFilename(name: string): string {
  const safe = name
    .replace(/[/\\?<>:*|"\p{Cc}]/gu, '')
    .replace(/[. ]+$/, '')
    .replace(/ /g, '-');

  return `${safe || 'table'}.csv`;
}
