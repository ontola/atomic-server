/**
 * High-level WebSocket client (auth, pending requests, subscriptions,
 * commit-over-WS). Wire format is defined by `ws-v2.ts` and
 * documented in `docs/src/websockets.md` — the canonical spec.
 * Server counterpart: `server/src/handlers/web_sockets.rs`.
 */

import {
  canonicalDriveHash,
  canonicalDriveHashV2,
} from './canonical-drive-hash.js';
import { createAuthentication } from './authentication.js';
import { commits } from './ontologies/commits.js';
import {
  isAgentSubject,
  canonicalizeScheme,
  emitSubjectForCaps,
} from './subject.js';
import { Resource } from './resource.js';
import type { StoreDatabase } from './client-db.native.js';
import { recordServerVersionFromWsProtocol } from './serverCapabilities.js';
import { StoreEvents, type Store, type DriveSyncSession } from './store.js';
import type { DriveItem } from './local-drive-copy.js';
import {
  AtomicError,
  ErrorType,
  RequestCancelledError,
  isNotFound,
  isUnauthorized,
} from './error.js';
import {
  type Commit,
  parseCommitJSON,
  serializeDeterministically,
  learnServerClock,
  isClockRefusal,
} from './commit.js';
import {
  Tag,
  Flags,
  ErrorCode,
  encodeAuth,
  encodeCommit,
  encodeGet,
  encodeGetMany,
  decodeGetManyResult,
  CAP_GET_MANY,
  CAP_SPARSE_SYNC,
  encodeHello,
  encodeSub,
  encodeUnsub,
  encodeKeepalive,
  decodeAuthOk,
  decodeChallenge,
  decodeCommit,
  busyRetryAfterMs,
  decodeCommitOk,
  decodeSyncResend,
  type DecodedUpdate,
  decodeUpdate,
  encodeSync,
  encodeEphemeral,
  decodeEphemeral,
  EphemeralKind,
  CAP_AGENT_LOG,
  CLIENT_CAPABILITIES,
  CLIENT_HELLO_NAME,
  decodeError,
  decodeSyncOk,
  decodeSyncDiff,
  decodeSyncPush,
  decodeBlobRequest,
  decodeBlobResponse,
  decodeDestroy,
  encodeBlobResponse,
  encodeBlobRequest,
  encodeSyncPushChunks,
  debugFrameInfo,
} from './ws-v2.js';
import { BLOB, CHUNKS } from './urls.js';
import { withDeadline } from './withDeadline.js';
import { bytesToHex } from './value.js';
import { chunkHashes, fetchFileBlobs } from './file-bytes.js';
import {
  livenessAction,
  LIVENESS_CHECK_MS,
  LIVENESS_PROBE_TIMEOUT_MS,
} from './liveness.js';
import { perfMark, perfSpan } from './perf-trace.js';
import {
  CAP_CLIENT_TELEMETRY,
  disableClientTelemetry,
  enableClientTelemetry,
  isListSubject,
  pageClock,
  recordClientOp,
  withClientOp,
  sincePageClock,
  type ClientOpKind,
  type PageClock,
} from './client-telemetry.js';
import { asError } from './error.js';
import { LoroLoader } from './loro-loader.js';

type Pending<T, Context = unknown> = Context & {
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

/** A request's timing: its span, the kind it counts as, and when the caller
 *  asked (before any wait for the socket or `AUTH`). */
interface RequestOp {
  close: ReturnType<typeof perfSpan>;
  kind: ClientOpKind;
  clock: PageClock;
}

function requestOp(
  close: ReturnType<typeof perfSpan>,
  kind: ClientOpKind,
): RequestOp {
  return { close, kind, clock: pageClock() };
}

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function frameBytes(data: unknown): number {
  if (data instanceof ArrayBuffer) return data.byteLength;
  if (typeof data === 'string') return data.length;

  return 0;
}

function takePending<T, Context>(
  requests: Map<number, Pending<T, Context>>,
  id: number,
) {
  const pending = requests.get(id);
  if (!pending) return undefined;
  requests.delete(id);
  clearTimeout(pending.timer);

  return pending;
}

interface BackgroundDatabaseContext {
  db: StoreDatabase;
  agent: string | undefined;
  signal: AbortSignal;
  stopWaiting?: () => void;
}

// A client-initiated handoff says nothing about a subject's readability.
// Keep it distinct from a network failure or a cancelled worker operation.
export class RetiredSocketError extends RequestCancelledError {}

/** A read cancelled by a client-side socket handoff. A commit interrupted
 * by the same handoff still needs normal delivery/error handling. */
export class RetiredReadError extends RetiredSocketError {}

/** How long a drive's sync probe waits so the screen's first reads are not
 *  queued behind the version-vector scan. */
const SYNC_PROBE_DELAY_MS = 2000;
/** A drive with this many resources (last time it was synced) has its first
 *  sync probe held back; see `runVVSync`. */
const LARGE_DRIVE_ENTRIES = 500;

function driveSizeKey(drive: string): string {
  return `atomic.driveSize:${drive}`;
}

function rememberedDriveSize(drive: string): number {
  try {
    return Number(localStorage.getItem(driveSizeKey(drive))) || 0;
  } catch {
    return 0;
  }
}

function rememberDriveSize(drive: string, size: number): void {
  try {
    localStorage.setItem(driveSizeKey(drive), String(size));
  } catch {
    // Blocked storage: the probe is simply not held back next time.
  }
}

// 5s is too tight for a shared atomic-server under suite-wide e2e load
// (auth race + drive sub + several parallel GETs queue up). Above ~10s, the
// failure mode is a real server hang or stuck WS, not transient slowness.
/** Envelopes verified per database call. The worker runs these calls only
 *  when it has nothing else to do, so there is no pause between them. */
const ENVELOPE_SLICE = 50;
/** Entries in one SYNC_PUSH chunk from which it counts as a bulk pull. */
const BULK_PULL_MIN_ENTRIES = 50;
/** Resources indexed for search per database call. */
const SEARCH_INDEX_SLICE = 100;

const REQUEST_TIMEOUT = 10000;
/** A pull that has not ended after this long is not holding reads back:
 *  its last chunk was lost, or will never come. */
const INCOMING_PULL_MAX_MS = 120_000;
/** How long {@link WSClient.fetchBlobs} waits for one attachment. */
const BLOB_FETCH_TIMEOUT = 15_000;
/** Attachments {@link WSClient.fetchBlobs} asks for at once. */
const BLOB_FETCH_CONCURRENCY = 8;

/** The typed error a GET (or one GET_MANY entry) is refused with. Legacy GET
 *  errors carry UNKNOWN plus the typed Rust error prefix; preserving the
 *  read result lets callers tell missing data from a server failure (and
 *  avoid subscribing to an absent drive). */
function getError(msg: { message: string; code: number }): AtomicError {
  const type = msg.message.startsWith('Resource not found.')
    ? ErrorType.NotFound
    : msg.message.startsWith('Unauthorized.')
      ? ErrorType.Unauthorized
      : ErrorType.Server;

  return new AtomicError(msg.message, type, msg.code);
}

/** How long `authenticate` waits for the server's `CHALLENGE` before signing
 *  a timestamp-only proof (a server that predates the frame never sends it). */
const CHALLENGE_WAIT_MS = 300;

/** Timed-out GETs remembered for a late answer; see `WSClient.lateGets`. */
const MAX_LATE_GETS = 256;

/** Presence updates held for a not-yet-sent subscribe; the heartbeat repeats
 *  the latest state, so a long backlog is never worth keeping. */
const MAX_HELD_PRESENCE_UPDATES = 16;
const WS_PROTOCOL = 'atomicdata-ws.v2';

const connectionFailedMessage = (url: URL): string =>
  `Could not connect to ${url.origin}. Check that the server is running and reachable.`;

// Optional perf-profiler hook. The data-browser app installs an object
// at `window.__atomicProfiler` that aggregates render + event counts;
// when it's present we feed WS frame traffic through it. Reverse-lookup
// of the Tag enum is cached so the hot path is just two property reads.
const TAG_NAMES: Record<number, string> = (() => {
  const out: Record<number, string> = {};

  for (const [name, value] of Object.entries(Tag)) {
    out[value as number] = name;
  }

  return out;
})();

function tagName(tag: number): string {
  return TAG_NAMES[tag] ?? `0x${tag.toString(16)}`;
}

function profilerTick(name: string, payload?: unknown): void {
  const w = globalThis as {
    __atomicProfiler?: { tick: (n: string, p?: unknown) => void };
  };
  w.__atomicProfiler?.tick(name, payload);
}

/**
 * Render one WS frame to the console as a collapsible group:
 *
 *   ▸ → UPDATE did:ad:abc... [snapshot] (820B)        ← always visible
 *       └─ { subject, flags, commitId, properties: { name: "...", ...} }
 *                                                     ← console.debug,
 *                                                       hidden unless the
 *                                                       DevTools log level
 *                                                       includes "Verbose".
 *
 * Modern browsers gate `console.debug` behind the verbose level by default,
 * so users get the headline they want without their console drowning in
 * snapshot blobs unless they ask for it. The group itself collapses by
 * default so multiple frames stay one line each.
 */
function logFrame(data: Uint8Array, direction: '→' | '←', color: string): void {
  const info = debugFrameInfo(data, direction);

  if (info.details === undefined) {
    console.debug(`%c${info.headline}`, `color: ${color}`);

    return;
  }

  console.groupCollapsed(`%c${info.headline}`, `color: ${color}`);

  try {
    const details = info.details() as Record<string, unknown>;
    // For UPDATE frames the raw `loroSnapshot` Uint8Array isn't useful at a
    // glance. Materialize it through a throwaway Resource and replace it
    // with a `properties` object containing the snapshot's propvals — same
    // shape the Sync page commit log uses, just inline in the console.
    const enriched = decodeUpdateProperties(details);
    console.debug(enriched);
  } catch (e) {
    console.debug('(failed to decode frame details)', e);
  }

  console.groupEnd();
}

/**
 * If the details payload looks like an UPDATE frame (has `loroSnapshot`),
 * decode the snapshot into propvals and swap it in. Falls back to the raw
 * details on any decode failure so a malformed snapshot can't break the
 * frame log.
 */
function decodeUpdateProperties(
  details: Record<string, unknown>,
): Record<string, unknown> {
  const snapshot = details.loroSnapshot;
  const subject = details.subject;

  if (!(snapshot instanceof Uint8Array) || typeof subject !== 'string') {
    return details;
  }

  try {
    const tmp = new Resource(subject);
    tmp.importLoroUpdate(snapshot);
    const properties: Record<string, unknown> = {};

    for (const [prop, value] of tmp.getEntries()) {
      // Skip the loro snapshot field itself — it's the bytes we just decoded.
      if (prop === 'https://atomicdata.dev/properties/loroUpdate') continue;
      properties[shortPropName(prop)] = value;
    }

    // Mutating-ish: keep the order so loroSnapshot stays at the bottom for
    // anyone who still wants to see the raw bytes.
    const { loroSnapshot, ...rest } = details;

    return { ...rest, properties, loroSnapshot };
  } catch {
    return details;
  }
}

function shortPropName(url: string): string {
  // `https://atomicdata.dev/properties/name` → `name`. For non-atomicdata.dev
  // properties (custom ontologies) the fragment after the last `/` is still
  // the most readable thing without a property cache.
  const lastSlash = url.lastIndexOf('/');

  return lastSlash >= 0 ? url.slice(lastSlash + 1) : url;
}

/** `createdAt` of a destroy commit in JSON-AD. */
function parseDestroyedAt(envelope: string): number | undefined {
  try {
    const at = JSON.parse(envelope)[commits.properties.createdAt];

    return typeof at === 'number' ? at : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A WebSocket client using the v2 binary protocol.
 * All messages are binary frames — no JSON-AD parsing on the hot path.
 */
export class WSClient {
  /** Tests set this to 0. */
  public static syncProbeDelayMs = SYNC_PROBE_DELAY_MS;

  private ws: WebSocket;
  private store: Store;
  private authPromise: Promise<void>;
  private openPromise: Promise<void>;

  private authenticatedWith: string | undefined;
  /** Drives whose `PRESENCE_SUBSCRIBE` is deferred behind `authenticate()` and
   *  not on the wire yet, with the presence updates produced meanwhile. The
   *  server only relays updates from current subscribers, so an update sent
   *  ahead of its subscribe frame is dropped; these go out right behind it. */
  private pendingPresence = new Map<string, Uint8Array[]>();
  private isAuthenticating = false;

  private _closed = false;
  private connection = new AbortController();
  private _retryDelay = 1000;
  private _retryTimer: ReturnType<typeof setTimeout> | undefined;
  private _onlineListener: (() => void) | undefined;
  private _driveUnsub: (() => void) | undefined;
  private _savedDriveUnsub: (() => void) | undefined;
  private _liveUpdatedUnsub: (() => void) | undefined;
  private _liveSavedUnsub: (() => void) | undefined;
  /** Subjects whose live SUB is considered sent on the current socket. Entries
   *  are removed by `unsubscribeResource`, and the set is cleared when the
   *  socket closes and in `reSubscribeAll` (which resends them). */
  private _liveSent = new Set<string>();
  /** Pending `RBSR_ITEMS` inventory responses, answered in order. */
  private _inventoryQueue: Array<(items: DriveItem[]) => void> = [];
  /** What the server said it speaks, from its `AUTH_OK` payload. */
  private _serverCaps: string[] = [];
  /** Liveness: when the last inbound frame arrived, when the outstanding
   *  `KEEPALIVE` probe was sent (`undefined` when none is), and the timer
   *  that checks both. A browser cannot
   *  observe the server's protocol-level pings, so without this a socket
   *  the network silently dropped stays "connected" until the next write
   *  fails — every subscription push in between is lost. */
  private _lastFrameAt = 0;
  private _probeSentAt: number | undefined;
  private _livenessTimer: ReturnType<typeof setInterval> | undefined;

  /** When true, all WS frames are logged to the console in human-readable form. */
  public debug =
    typeof localStorage !== 'undefined' &&
    localStorage.getItem('ws-debug') === '1';

  private pendingGets = new Map<number, Pending<Resource>>();
  private pendingGetManys = new Map<
    number,
    Pending<Array<Resource | Error>, { subjects: string[] }>
  >();
  // A slim COMMIT_OK only carries an id, so keep the signed commit.
  private pendingCommits = new Map<
    number,
    Pending<Commit, { commit: Commit }>
  >();
  private nextRequestId = 1;
  /** GETs that timed out, by request id, so an answer the server still sends
   *  afterwards is not lost: a late UPDATE lands by its subject anyway, but an
   *  ERROR names only the id. Bounded; an id leaves when it is reused. */
  private lateGets = new Map<number, string>();
  /** Callers of {@link fetchBlobs} waiting for a hash (hex) to arrive. A
   *  `BLOB_RESPONSE` carries no request id, so they are matched by hash. */
  private blobWaiters = new Map<string, Set<(bytes: Uint8Array) => void>>();
  /** Files in chunks that are complete in a database, by their `blob`. */
  private filesChecked = new WeakMap<object, Set<string>>();
  /** The nonce the server sent in its `CHALLENGE` (0x42) on this socket.
   *  `authenticate` signs `{origin}#{nonce}` so the proof is good here
   *  only. Reset with every new socket. */
  private _challengeNonce: string | undefined;
  /** The drive this socket currently holds a `SUB` for, so a drive switch
   *  can `UNSUB` it. Reset with every new socket (the server forgets
   *  subscriptions with the connection). */
  private _subscribedDrive: string | undefined;

  /** Drives whose pull the server is streaming to this socket: from a
   *  `SYNC_DIFF` that announces pushes to its last `SYNC_PUSH`, with when it
   *  started and on which connection. */
  private _incomingPulls = new Map<
    string,
    { since: number; signal: AbortSignal }
  >();

  /**
   * Whether the server is streaming a drive pull to this socket now. A
   * server before 22 Dec 2026 writes a whole pull at once, and the socket
   * delivers in order, so the answer to a GET sent meanwhile arrives after
   * the last chunk: 11 MB at 1 MB/s timed a GET out that the server had
   * answered in milliseconds. A newer server writes the pull in turns, but a
   * proxy that buffers the socket still holds the answer behind what it
   * buffered. A read that should not wait for that asks over HTTP instead.
   */
  public get receivingPull(): boolean {
    const now = nowMs();

    for (const [drive, pull] of this._incomingPulls) {
      if (
        pull.signal !== this.connection.signal ||
        pull.signal.aborted ||
        now - pull.since > INCOMING_PULL_MAX_MS
      ) {
        this._incomingPulls.delete(drive);
      } else {
        return true;
      }
    }

    return false;
  }

  /** Bytes received on this socket so far, and when the frame being handled
   *  now arrived with how many bytes came before it. A request's answer is
   *  resolved while its frame is handled, so its timing can tell the wait for
   *  the answer from the work on it, and what arrived ahead of it. */
  private _bytesIn = 0;
  private _arrival: { at: number; bytesBefore: number } | undefined;

  /** Register before sending so even an immediate reply finds its request. */
  private request<T, Context>(
    requests: Map<number, Pending<T, Context>>,
    context: Context,
    encode: (id: number) => Uint8Array,
    op: RequestOp,
    timeoutError: () => Error,
    onTimeout?: (id: number) => void,
  ): Promise<T> {
    const id = this.nextRequestId++;
    if (this.nextRequestId > 0xffff) this.nextRequestId = 1;
    this.lateGets.delete(id);
    const sentAt = nowMs();
    const sentBytes = this._bytesIn;
    let counted = false;

    const close = (payload?: Parameters<RequestOp['close']>[0]) => {
      op.close(payload);
      if (counted) return;
      counted = true;
      const { ms, ...page } = sincePageClock(op.clock);
      const arrival = this._arrival;
      const now = nowMs();
      const arrivedAt = arrival?.at ?? now;
      recordClientOp(op.kind, ms, {
        ...page,
        wait: sentAt - op.clock.at,
        server: arrivedAt - sentAt,
        local: arrival ? now - arrival.at : undefined,
        behind: ((arrival?.bytesBefore ?? this._bytesIn) - sentBytes) / 1024,
      });
    };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        requests.delete(id);
        onTimeout?.(id);
        close({ err: 'timeout' });
        reject(timeoutError());
      }, REQUEST_TIMEOUT);

      requests.set(id, {
        ...context,
        timer,
        resolve(value) {
          close('ok');
          resolve(value);
        },
        reject(error) {
          close({ err: error.message });
          reject(error);
        },
      });

      try {
        this.sendBinary(encode(id));
      } catch (error) {
        takePending(requests, id)?.reject(asError(error));
      }
    });
  }

  private rejectAllPending(reason: string, cancellation = false): void {
    const err = cancellation
      ? new RetiredSocketError(reason)
      : new AtomicError(reason, ErrorType.Server);
    const readError = cancellation ? new RetiredReadError(reason) : err;
    // No answer arrives on a closed socket.
    this.lateGets.clear();

    // Fail any in-flight `waitForTag` calls (e.g. an AUTH_OK that
    // will never arrive because the socket died mid-handshake).
    if (this.tagRejectors.size > 0) {
      const rejectors = [...this.tagRejectors];
      this.tagRejectors.clear();
      this.tagListeners.clear();
      for (const r of rejectors) r(err);
    }

    for (const requests of [
      this.pendingGets,
      this.pendingCommits,
      this.pendingGetManys,
    ]) {
      for (const pending of requests.values()) {
        clearTimeout(pending.timer);
        pending.reject(requests === this.pendingCommits ? err : readError);
      }

      requests.clear();
    }
  }

  constructor(url: string, store: Store) {
    this.store = store;
    this.handleMessage = this.handleMessage.bind(this);
    this.handleOpen = this.handleOpen.bind(this);

    // Switching (or first setting) the drive must (re)subscribe for live
    // commit fan-out. The drive is often chosen AFTER the socket opens — a
    // returning user's `setDrive` on hydration, or a deep-linked/anonymous
    // session adopting a drive once the resource resolves — so subscribing
    // only inside the connect handshake misses it. Idempotent server-side.
    this._driveUnsub = store.on(StoreEvents.DriveChanged, () => {
      this.store.cancelActiveDriveSyncs(this.connection.signal);
      this.subscribeToDrive();
      void this.reconcileSubscribedDrive();
    });

    this._savedDriveUnsub = store.on(StoreEvents.ResourceSaved, resource => {
      if (
        resource.subject === store.getDrive() &&
        this._subscribedDrive !== resource.subject
      ) {
        this.subscribeToDrive();
        void this.reconcileSubscribedDrive();
      }
    });

    this._liveUpdatedUnsub = store.on(StoreEvents.ResourceUpdated, resource => {
      this.retryLiveSubscription(store.normalizeSubject(resource.subject));
    });

    // A first save clears the genesis before ResourceSaved fires, and
    // ResourceUpdated is not guaranteed to follow: retry a held SUB here too.
    this._liveSavedUnsub = store.on(StoreEvents.ResourceSaved, resource => {
      this.retryLiveSubscription(store.normalizeSubject(resource.subject));
    });

    const wsURL = new URL(url);
    wsURL.protocol = wsURL.protocol === 'http:' ? 'ws' : 'wss';
    wsURL.pathname = '/ws';

    this.authPromise = Promise.resolve();

    const createSocket = () => {
      this.connection.abort(new RetiredSocketError('WebSocket replaced'));
      this.rejectAllPending('WebSocket replaced', true);
      this.connection = new AbortController();
      this.owedSyncReplies.clear();
      const { signal } = this.connection;
      signal.addEventListener('abort', () => {
        this.store.cancelActiveDriveSyncs(signal);
      });
      const ws = new WebSocket(wsURL.toString(), [WS_PROTOCOL]);
      ws.binaryType = 'arraybuffer';
      let opened = false;

      ws.addEventListener('message', event => {
        if (!signal.aborted) this.handleMessage(event);
      });
      let ended = false;
      let rejectOpen: (error: AtomicError) => void = () => undefined;

      // Tears this socket down and schedules the next attempt. Runs at most
      // once per socket: normally from `close`, but also from `error` when the
      // socket never opened, because Node's WebSocket (undici) fires only
      // `error` on a refused connection, never `close`. Waiting for `close`
      // there left the client without a retry and `openPromise` pending, so a
      // client whose first attempt hit a server that was not up yet stayed
      // offline for good.
      const end = (error: string | undefined) => {
        if (ended) return;
        ended = true;
        // Explicit close already tears down this client synchronously. Its
        // later event must not overwrite a replacement socket's live state.
        if (this._closed || ws !== this.ws) return;
        this.connection.abort(new RequestCancelledError('WebSocket closed'));

        if (!opened) {
          // A socket that dies before opening must REJECT `openPromise`, not
          // leave it pending forever. `authenticate()` awaits it while
          // holding `isAuthenticating`, and its `finally` (the only thing
          // that clears that flag) is downstream of this await. A
          // never-settling promise therefore pins the flag for the lifetime
          // of the client: the retry loop reconnects, the new socket opens,
          // and its `authenticate()` takes the `if (this.isAuthenticating)
          // await this.authPromise` branch onto the dead promise and waits
          // forever. Auth never completes, so `reportConnected(true)` never
          // fires and the app sits on "Offline" next to a server answering
          // in milliseconds. Reproduced on a cold start where the webview is
          // ready before the embedded server binds.
          rejectOpen(
            new AtomicError(
              `WebSocket to ${wsURL.origin} closed before it opened`,
              ErrorType.Server,
            ),
          );
        }

        this.reportConnected(false, error);
        this.rejectAllPending('WebSocket closed before response arrived');
        this.stopLiveness();
        this._serverCaps = [];
        this._challengeNonce = undefined;
        this._subscribedDrive = undefined;
        this._liveSent.clear();

        this._retryTimer = setTimeout(() => {
          this.authenticatedWith = undefined;
          createSocket();
        }, this._retryDelay);
        this._retryDelay = Math.min(this._retryDelay * 2, 30000);
      };

      ws.addEventListener('error', () => {
        if (this._closed || ws !== this.ws) return;

        if (!opened) {
          console.warn('[WS] Connection failed');
          end(connectionFailedMessage(wsURL));

          return;
        }

        this.connection.abort(new RequestCancelledError('WebSocket error'));
        this.reportConnected(false, connectionFailedMessage(wsURL));
        // Some environments fire error without an immediately-following
        // close. Reject anyway — if close does fire later, the second
        // rejectAllPending sees an empty Map and is a no-op.
        this.rejectAllPending('WebSocket error before response arrived');
      });
      ws.addEventListener('close', (ev: CloseEvent) => {
        if (this._closed || ws !== this.ws) return;

        // Surface CloseEvent metadata so an unexplained reconnect loop
        // names its own cause: code 1000=normal, 1001=going away,
        // 1006=abnormal (no close frame seen — usually network drop or
        // TCP RST), 1009=message too big, 1011=server unexpected
        // condition. `reason` is whatever the server sent; `wasClean`
        // tells us if the closing handshake completed. Without this the
        // user-visible "Connection ... closed" line gives no signal of
        // what actually killed the connection.
        if (!ended) {
          console.warn(
            `[WS] close code=${ev.code} reason=${JSON.stringify(ev.reason)} wasClean=${ev.wasClean} opened=${opened}`,
          );
        }

        end(
          opened
            ? `Connection to ${wsURL.origin} closed (code=${ev.code}${ev.reason ? `, reason=${ev.reason}` : ''}).`
            : connectionFailedMessage(wsURL),
        );
      });
      this.openPromise = new Promise((resolve, reject) => {
        rejectOpen = reject;

        const onOpen = () => {
          opened = true;
          this._retryDelay = 1000;
          resolve();
          // setServerConnected(true) is deliberately NOT called here.
          // Firing it on WS open creates a race window between OPEN and
          // AUTH_OK: useResource(drive) can fire during that gap, see
          // `_serverConnected === true`, take the online fetch path, and
          // call ws.fetch — which itself awaits `authenticate()`. If the
          // auth handshake is slow (Rosetta-translated crypto, busy
          // server), the GET frame is never sent until auth completes,
          // and ws.fetch's REQUEST_TIMEOUT only starts AFTER auth, so a
          // stalled handshake hangs every fetch indefinitely. `handleOpen`
          // below flips the flag at the right moment: immediately when
          // there's no agent to authenticate, otherwise after AUTH_OK.
          this.handleOpen();
        };

        ws.addEventListener('open', () => {
          if (LoroLoader.isLoaded()) {
            onOpen();

            return;
          }

          // Frames from the server carry Loro updates. Count the socket as
          // open once Loro can read them: an UPDATE that arrived before that
          // was dropped, and the GET waiting for it timed out after 10 s.
          LoroLoader.ensure().then(
            () => {
              if (!this._closed && ws === this.ws) onOpen();
            },
            (e: unknown) => {
              if (this._closed || ws !== this.ws) return;
              const error = e instanceof Error ? e : new Error(String(e));
              reject(error);
              this.rejectAllPending(error.message);
            },
          );
        });
      });
      // Nobody awaits `openPromise` until an auth or fetch needs it, so a
      // rejection that arrives first would surface as an unhandled rejection.
      // This derived catch absorbs that; awaiters still see the rejection.
      this.openPromise.catch(() => undefined);

      this.ws = ws;
    };

    createSocket();

    // Wake the retry loop immediately when the OS reports network back
    // up — otherwise we wait out the current backoff (up to 30 s) before
    // even trying. Matches the dagger-flake pattern where `setOffline(false)`
    // doesn't reconnect within the test timeout. No-op outside the browser.
    if (
      typeof window !== 'undefined' &&
      typeof window.addEventListener === 'function'
    ) {
      this._onlineListener = () => {
        // Skip if the WS is already trying or up. Without the CONNECTING
        // guard, a fast online-then-timer race can spawn two sockets:
        // the retry timer fires first → socket1 created → online event
        // fires next → my handler creates socket2 → socket1 leaks.
        if (this._closed) return;
        const rs = this.ws.readyState;
        if (rs === WebSocket.OPEN || rs === WebSocket.CONNECTING) return;

        if (this._retryTimer) {
          clearTimeout(this._retryTimer);
          this._retryTimer = undefined;
        }

        this._retryDelay = 1000;
        this.authenticatedWith = undefined;
        createSocket();
      };

      window.addEventListener('online', this._onlineListener);
    }
  }

  public get readyState(): number {
    return this.ws.readyState;
  }

  public close(): void {
    this._closed = true;
    clearTimeout(this.envelopeDrain);
    this.discardBackground(this.backgroundContext);
    this.connection.abort(new RetiredSocketError('WebSocket closed by client'));

    if (this._retryTimer) {
      clearTimeout(this._retryTimer);
    }

    this._driveUnsub?.();
    this._driveUnsub = undefined;
    this._savedDriveUnsub?.();
    this._savedDriveUnsub = undefined;
    this._liveUpdatedUnsub?.();
    this._liveUpdatedUnsub = undefined;
    this._liveSavedUnsub?.();
    this._liveSavedUnsub = undefined;

    if (
      this._onlineListener &&
      typeof window !== 'undefined' &&
      typeof window.removeEventListener === 'function'
    ) {
      window.removeEventListener('online', this._onlineListener);
      this._onlineListener = undefined;
    }

    // Flip the flag and fail in-flight requests NOW, synchronously — we
    // initiated this close, so we don't need to wait for the `close`
    // event to tell us the connection is gone. Relying on the event is
    // fragile: once the transport is already blocked (offline toggle, a
    // dropped link), Chromium can suppress or delay `close`, leaving
    // `serverConnected` stuck at true and pending GETs/commits hanging
    // until their own timeouts. The event handler still runs if it fires,
    // but both calls are idempotent (flag re-set to false, empty maps).
    this.reportConnected(false);
    this.rejectAllPending('WebSocket closed by client', true);
    this.stopLiveness();

    this.ws.close();
  }

  // ---- Authentication ----

  public async authenticate(fetchAll?: boolean): Promise<void> {
    if (this._closed)
      throw new RetiredSocketError('WebSocket closed by client');
    const agent = this.store.getAgent();

    if (!agent?.subject) return;
    if (this.authenticatedWith === agent.subject && !fetchAll) return;

    // An in-flight auth might be for a DIFFERENT (e.g. now-stale) agent. Wait
    // for it to settle, then check whether we still need to authenticate as
    // the current agent. Without this re-check, calling `setAgent(newAgent)`
    // mid-flight (e.g. onboarding swapping the dev-drive agent for a freshly-
    // created one) silently keeps the WS bound to the old agent, and the next
    // `ws.fetch(newAgent.subject)` returns 401 because the old agent has no
    // read rights on the new agent's resource.
    if (this.isAuthenticating) {
      try {
        await this.authPromise;
      } catch {}

      if (this.authenticatedWith === agent.subject && !fetchAll) return;
    }

    const { signal } = this.connection;
    signal.throwIfAborted();
    this.isAuthenticating = true;

    this.authPromise = (async () => {
      try {
        await waitForConnection(this.openPromise, signal);
        signal.throwIfAborted();
        // The server's CHALLENGE is its first frame; on a current server it
        // has arrived by the time anyone calls `authenticate`. The short wait
        // covers the race, and costs its full length only against a server
        // that predates the frame — which then gets the timestamp-only proof
        // it expects.
        const nonce = await waitForConnection(this.awaitChallenge(), signal);
        signal.throwIfAborted();
        const subject = nonce
          ? `${this.serverOrigin}#${nonce}`
          : this.serverOrigin;
        const json = await waitForConnection(
          createAuthentication(subject, agent),
          signal,
        );
        signal.throwIfAborted();
        // Challenge waiting/signing can finish after disconnect(). Never send
        // on that socket or install a new AUTH_OK waiter after close drained it.
        if (this._closed || this.readyState !== WebSocket.OPEN)
          throw new RequestCancelledError(
            'WebSocket closed during authentication',
          );

        const authenticated = this.waitForTag(Tag.AUTH_OK);
        this.sendBinary(encodeAuth(JSON.stringify(json)));

        // Wait for AUTH_OK — rejected by the close handler if the socket
        // dies mid-handshake, otherwise waits as long as needed.
        await waitForConnection(authenticated, signal);
        signal.throwIfAborted();

        this.authenticatedWith = agent.subject;
        recordServerVersionFromWsProtocol(
          this.ws.protocol || WS_PROTOCOL,
          this.serverOrigin,
        );

        // Re-subscribe to the drive + active Loro sync and ephemeral channels.
        // `reSubscribeAll` now owns the drive SUB (for both authenticated and
        // anonymous sessions), so there's no separate `encodeSub` here.
        this.reSubscribeAll();

        // Refetch resources that had 401 errors
        if (fetchAll) {
          // Not awaited: computing the drive's sync state takes seconds on a
          // large drive, and `authenticate` resolving is what tells the store
          // the server is connected, so every read waited for it.
          void this.reconcileSubscribedDrive().catch(() => undefined);
          // Anything a previous session left without search entries.
          this.scheduleBackgroundImport();

          for (const resource of this.store.resources.values()) {
            if (resource.isUnauthorized()) {
              this.fetch(resource.subject).catch(() => {});
            }
          }
        }
      } finally {
        this.isAuthenticating = false;
      }
    })();

    return this.authPromise;
  }

  /** The nonce from this socket's `CHALLENGE`, waiting briefly for it if
   *  the server has not sent one yet. `undefined` on a server that never
   *  will. */
  private async awaitChallenge(): Promise<string | undefined> {
    if (this._challengeNonce) return this._challengeNonce;

    await this.waitForTag(Tag.CHALLENGE, CHALLENGE_WAIT_MS).catch(
      () => undefined,
    );

    return this._challengeNonce;
  }

  /** The nonce this socket's AUTH proofs answer, once the server sent it.
   *  Exposed for tests. */
  public get challengeNonce(): string | undefined {
    return this._challengeNonce;
  }

  // ---- Resource operations ----

  /**
   * Cancel the drive-wide subscription `subscribeToDrive` registered
   * (binary `UNSUB`, 0x21). The server stops fanning that drive's commits
   * to this connection; nothing is answered. Per-resource `SUBSCRIBE` /
   * `UNSUBSCRIBE` text frames are not used by the browser (it is drive-`SUB`
   * only), so there is no per-resource counterpart here.
   */
  public unsubscribeFromDrive(drive: string): void {
    if (this.readyState !== WebSocket.OPEN) {
      return;
    }

    // A live subscription still holds this subject, and the server keeps one
    // subscription per (connection, subject): leave it, and record that it is
    // subscribed so it is neither lost nor sent twice.
    const held = this.store.normalizeSubject(drive);

    if (this.store.liveSubjects.has(held)) {
      this._liveSent.add(held);

      return;
    }

    this.sendBinary(encodeUnsub(this.wireSubject(drive)));
  }

  /** Capability names the server advertised on `AUTH_OK` (see
   *  `ServerCapability`). Empty before authentication and for servers older
   *  than 2026-09. */
  public get serverCapabilities(): string[] {
    return [...this._serverCaps];
  }

  /** Subjects on the wire: `atomic:` if the server listed `canonical-scheme`, else `did:ad:`. */
  private wireSubject(subject: string): string {
    return emitSubjectForCaps(subject, this._serverCaps);
  }

  private wireSubjectMap<T>(values: Record<string, T>): Record<string, T> {
    return Object.fromEntries(
      Object.entries(values).map(([s, value]) => [this.wireSubject(s), value]),
    );
  }

  /** A resource by the subject a server answered with. A server without
   *  `canonical-scheme` echoes the `did:ad:` we sent while the store keys
   *  canonically, so the canonical spelling is tried second. */
  private hydratedResource(subject: string): Resource | undefined {
    return (
      this.store.resources.get(subject) ??
      this.store.resources.get(canonicalizeScheme(subject))
    );
  }

  /** Subscribe to vector index status updates for a drive root (see server `SUBSCRIBE_INDEX_STATUS`). */
  public subscribeIndexStatus(drive: string): void {
    void this.authenticate()
      .then(() => {
        if (this._closed || this.readyState !== WebSocket.OPEN) return;
        if (
          !this.store.isLiveSyncedDrive(drive) ||
          !this.store.getIndexSubscriptions().includes(drive)
        )
          return;
        this.ws.send('SUBSCRIBE_INDEX_STATUS ' + JSON.stringify({ drive }));
      })
      .catch(() => {
        // The handshake reports failures; disconnect is a normal cancellation.
      });
  }

  public unsubscribeIndexStatus(drive: string): void {
    if (this.readyState !== WebSocket.OPEN) {
      return;
    }

    this.ws.send('UNSUBSCRIBE_INDEX_STATUS ' + JSON.stringify({ drive }));
  }

  /** Subscribe to the ephemeral presence channel of a drive (issue #1229).
   *  Waits for auth like `subscribeIndexStatus`: the server checks drive
   *  read access at subscribe time, so subscribing pre-auth would get
   *  refused for any non-public drive. */
  public subscribePresence(drive: string): void {
    if (!this.pendingPresence.has(drive)) this.pendingPresence.set(drive, []);

    // authPromise initially resolves even before authentication starts.
    // Kick off authentication instead of treating that promise as readiness.
    void this.authenticate()
      .then(() => {
        const held = this.pendingPresence.get(drive);
        this.pendingPresence.delete(drive);

        if (
          this.readyState !== WebSocket.OPEN ||
          !this.authenticatedWith ||
          this.authenticatedWith !== this.store.getAgent()?.subject
        )
          return;
        this.ws.send(
          'PRESENCE_SUBSCRIBE ' + JSON.stringify({ subject: drive }),
        );

        // `held` is gone when a withdrawn or repeated subscribe got here first.
        for (const update of held ?? []) this.sendPresenceUpdate(drive, update);
      })
      .catch(() => {
        // authenticate() reports the handshake failure. Never subscribe after it.
        this.pendingPresence.delete(drive);
      });
  }

  public unsubscribePresence(drive: string): void {
    this.pendingPresence.delete(drive);

    if (this.readyState !== WebSocket.OPEN) {
      return;
    }

    this.ws.send('PRESENCE_UNSUBSCRIBE ' + JSON.stringify({ subject: drive }));
  }

  /** Broadcast presence bytes for `drive` as an `EPHEMERAL` frame. */
  public sendPresenceUpdate(drive: string, update: Uint8Array): void {
    // Authenticated but not yet subscribed: the subscribe frame is a promise
    // callback away, and the server drops updates from non-subscribers.
    const held = this.pendingPresence.get(drive);

    if (
      held &&
      this.readyState === WebSocket.OPEN &&
      this.isAuthenticatedAsCurrentAgent()
    ) {
      if (held.length >= MAX_HELD_PRESENCE_UPDATES) held.shift();
      held.push(update);

      return;
    }

    this.sendEphemeral(EphemeralKind.PRESENCE, drive, update);
  }

  private isAuthenticatedAsCurrentAgent(): boolean {
    return (
      !!this.authenticatedWith &&
      this.authenticatedWith === this.store.getAgent()?.subject
    );
  }

  /** One `EPHEMERAL (0x40)` frame; `kind` says which channel. The agent
   *  field is left empty: the server attributes the frame to this
   *  connection's authenticated identity and stamps that on the way out. */
  private sendEphemeral(kind: number, subject: string, update: Uint8Array) {
    if (this.readyState !== WebSocket.OPEN) return;
    // Ephemera are transient: sending old cursor/presence data after a
    // handshake (or under the previous identity) is incorrect. The next
    // live update will publish once authentication has completed.
    if (!this.isAuthenticatedAsCurrentAgent()) return;
    this.sendBinary(encodeEphemeral(kind, subject, '', update));
  }

  private requireOpen(action: string): void {
    // close() may have run between authenticate() and this continuation.
    if (this._closed)
      throw new RetiredSocketError('WebSocket closed by client');

    if (this.readyState !== WebSocket.OPEN) {
      throw new AtomicError(
        `WebSocket not open, cannot ${action}`,
        ErrorType.Server,
      );
    }
  }

  /** Sends a GET message for some resource over websockets. */
  public async fetch(subject: string): Promise<Resource> {
    const op = requestOp(
      perfSpan('ws.GET', { subject: subject.slice(0, 200) }),
      isListSubject(subject) ? 'query.fetch' : 'resource.fetch',
    );
    // Kick off authentication even if handleOpen hasn't yet. Just awaiting
    // authPromise can race setAgent and cache a public, filtered response.
    await this.authenticate();
    this.requireOpen(`fetch ${subject}`);

    return this.request(
      this.pendingGets,
      {},
      id => encodeGet(id, this.wireSubject(subject)),
      op,
      () =>
        new AtomicError(
          'Timed out waiting for the resource to load.',
          ErrorType.Transport,
        ),
      id => {
        this.lateGets.set(id, subject);

        if (this.lateGets.size > MAX_LATE_GETS) {
          this.lateGets.delete(this.lateGets.keys().next().value!);
        }
      },
    );
  }

  /** Whether the server understands `GET_MANY` (advertised on `AUTH_OK`). */
  public get supportsGetMany(): boolean {
    return this._serverCaps.includes(CAP_GET_MANY);
  }

  /**
   * Fetch a list of subjects in one round trip. Returns one entry per
   * subject, in order: the hydrated Resource, or the Error a single GET
   * would have rejected with. Falls back to individual GETs on a server
   * without the `get-many` capability, so callers need not care.
   */
  public async fetchMany(subjects: string[]): Promise<Array<Resource | Error>> {
    if (subjects.length === 0) return [];
    const clock = pageClock();
    await this.authenticate();
    this.requireOpen(`fetch ${subjects.length} subjects`);

    if (!this.supportsGetMany) {
      return Promise.all(
        subjects.map(subject =>
          this.fetch(subject).catch((e: unknown) => {
            // A cancellation belongs to the whole request, just as on GET_MANY.
            if (e instanceof RetiredSocketError) throw e;

            return asError(e);
          }),
        ),
      );
    }

    return this.request(
      this.pendingGetManys,
      { subjects },
      id =>
        encodeGetMany(
          id,
          subjects.map(s => this.wireSubject(s)),
        ),
      {
        close: perfSpan('ws.GET_MANY', { count: subjects.length }),
        kind: 'resource.fetch_many',
        clock,
      },
      () =>
        new AtomicError(
          'Timed out waiting for the resources to load.',
          ErrorType.Transport,
        ),
    );
  }

  /**
   * Ask the server for these attachments and resolve once each has arrived
   * and been stored, or `timeoutMs` passed without it. Never rejects: the
   * caller reads the local database to see what came. A server that lacks a
   * blob answers with an uncorrelated "Blob not found", so a missing one shows
   * up as a timeout. A file that arrives later is stored all the same. A few
   * at a time, since each answer carries a whole file.
   */
  public async fetchBlobs(
    hashes: Uint8Array[],
    timeoutMs = BLOB_FETCH_TIMEOUT,
  ): Promise<void> {
    for (let i = 0; i < hashes.length; i += BLOB_FETCH_CONCURRENCY) {
      if (this.readyState !== WebSocket.OPEN) return;

      await Promise.all(
        hashes
          .slice(i, i + BLOB_FETCH_CONCURRENCY)
          .map(hash =>
            withDeadline(this.fetchBlob(hash), timeoutMs, undefined),
          ),
      );
    }
  }

  /** Resolves once the bytes are in the database that is open now. */
  private async fetchBlob(hash: Uint8Array): Promise<void> {
    const db = this.store.getClientDb();
    const key = bytesToHex(hash);

    const bytes = await new Promise<Uint8Array>(resolve => {
      const waiters = this.blobWaiters.get(key) ?? new Set();
      this.blobWaiters.set(key, waiters.add(resolve));
      this.sendBinary(encodeBlobRequest(hash));
    });

    try {
      if (
        db &&
        db === this.store.getClientDb() &&
        bytesToHex(await db.blake3Hash(bytes)) === key &&
        db === this.store.getClientDb()
      )
        await db.putBlob(hash, bytes);
    } catch (e) {
      console.warn('[WS] storing a received blob failed:', e);
    }
  }

  /**
   * Send a signed commit over the WebSocket. Resolves with the
   * server's created commit resource (same shape as HTTP `/commit`
   * returns) once a `COMMIT_OK` with a matching request id arrives.
   *
   * Throws `AtomicError` on `ERROR` with the same request id, on
   * socket close mid-flight (`rejectAllPending`), or on timeout.
   *
   * The server stores the commit's `connection_id` as the event
   * source and suppresses broadcasts back to this connection — the
   * client never receives its own commit as a subscription push.
   * HTTP `/commit` remains the fallback when the WS isn't usable.
   */
  public async postCommit(commit: Commit): Promise<Commit> {
    const op = requestOp(perfSpan('ws.COMMIT'), 'commit.ack');
    await this.authenticate();
    this.requireOpen('post commit');

    // `true`: keep the genesis subject in the network body so the server uses
    // the real (cert-minted) DID instead of re-deriving it from the signature.
    const serialized = serializeDeterministically({ ...commit }, true);

    return this.request(
      this.pendingCommits,
      { commit },
      id => encodeCommit(id, serialized),
      op,
      () =>
        new AtomicError(
          `COMMIT timed out after ${REQUEST_TIMEOUT}ms.`,
          ErrorType.Server,
        ),
    );
  }

  // ---- Loro sync (real-time collaboration) ----

  /** Send a text frame `<prefix> <payload>` if the WS is open.
   *  Loro sync still uses text frames (low-frequency, will migrate
   *  to binary later). No-op on non-open sockets. */
  private sendText(prefix: string, payload: string): void {
    if (this.readyState !== WebSocket.OPEN) return;

    if (this.debug) {
      console.debug(`[WS] sendText: ${prefix} ${payload.slice(0, 100)}...`);
    }

    // Must send a string: `ws.send(Uint8Array)` emits a *binary* frame, which
    // the server routes by tag byte and drops as an unknown tag.
    this.ws.send(`${prefix} ${payload}`);
  }

  public subscribeLoroSync(subject: string): void {
    if (!this.store.isLiveSyncedSubject(subject)) return;
    this.sendText('LORO_SYNC_SUBSCRIBE', JSON.stringify({ subject }));
  }

  public unsubscribeLoroSync(subject: string): void {
    this.sendText('LORO_SYNC_UNSUBSCRIBE', JSON.stringify({ subject }));
  }

  /** An edit in progress on `subject` (raw Loro update bytes). */
  public sendLoroSyncUpdate(subject: string, update: Uint8Array): void {
    this.sendEphemeral(EphemeralKind.DOC, subject, update);
  }

  /** Cursors for `subject` (raw `EphemeralStore` bytes). */
  public sendLoroEphemeralUpdate(subject: string, update: Uint8Array): void {
    this.sendEphemeral(EphemeralKind.LORO, subject, update);
  }

  /** Send a binary frame, logging it in debug mode. */
  private sendBinary(frame: Uint8Array) {
    if (this.debug) {
      logFrame(frame, '→', '#9bf');
    }

    if (frame.length > 0)
      profilerTick(`ws.out.${tagName(frame[0])}`, frame.length);

    this.ws.send(new Uint8Array(frame));
  }

  // ---- Private: message handling ----

  /**
   * The app's own server asks for browser timings by listing
   * `client-telemetry` on `AUTH_OK`, and only while it exports telemetry
   * itself. Any other server's socket (a foreign drive's) changes nothing.
   */
  private applyClientTelemetryCap(): void {
    let isAppServer = false;

    try {
      isAppServer =
        new URL(this.store.getServerUrl()).origin === this.serverOrigin;
    } catch {
      return;
    }

    if (!isAppServer) return;

    if (this._serverCaps.includes(CAP_CLIENT_TELEMETRY)) {
      enableClientTelemetry(this.serverOrigin);
    } else {
      disableClientTelemetry();
    }
  }

  private get serverOrigin(): string {
    const url = new URL(this.ws.url);
    url.protocol = url.protocol === 'ws:' ? 'http:' : 'https:';

    return url.origin;
  }

  /**
   * Report this socket's health as the app's connection state — but only if
   * this socket IS the app's server.
   *
   * A client holds one socket per origin it talks to, and adopting drives from
   * a previous account adds origins the app does not depend on. Those servers
   * can be old (no v2 websocket protocol), unreachable, or simply gone, and
   * their sockets fail and retry forever. Ungated, each failure flipped the
   * whole store to disconnected — so the app showed "Working offline" and
   * queued writes while its own server sat there answering in under a
   * millisecond. On desktop, where no ClientDb backs the outbox, those queued
   * writes are then lost on restart.
   */
  private reportConnected(connected: boolean, error?: string): void {
    let isPrimary = false;

    try {
      isPrimary =
        new URL(this.store.getServerUrl()).origin === this.serverOrigin;
    } catch {
      isPrimary = false;
    }

    if (!isPrimary) return;

    this.store.setServerConnected(connected, error);
  }

  private handleMessage(ev: MessageEvent) {
    // Any inbound frame proves the socket is alive.
    this._lastFrameAt = Date.now();
    this._probeSentAt = undefined;
    this._arrival = { at: nowMs(), bytesBefore: this._bytesIn };
    this._bytesIn += frameBytes(ev.data);

    try {
      if (ev.data instanceof ArrayBuffer) {
        this.handleBinary(new Uint8Array(ev.data));
      } else if (typeof ev.data === 'string') {
        // Legacy text messages (Loro sync, query updates) — handle minimally
        this.handleText(ev.data);
      }
    } finally {
      this._arrival = undefined;
    }
  }

  private applyUpdate(
    { subject, loroBytes, commitId, flags }: DecodedUpdate,
    isGetResponse: boolean,
  ): Resource | undefined {
    const isPush = !isGetResponse && !!(flags & Flags.PUSH);
    this.store.applyIncoming({
      subject,
      loroBytes,
      commitId,
      source: isPush ? 'ws-sub-push' : 'ws-pending-get',
      // Only a requested snapshot can replace a partial document seeded by a SUB.
      replaceLoroDocsFromRemote: isGetResponse && !!(flags & Flags.SNAPSHOT),
    });

    return this.hydratedResource(subject);
  }

  private handleBinary(data: Uint8Array) {
    if (data.length === 0) return;

    if (this.debug) {
      logFrame(data, '←', '#6b9');
    }

    const tag = data[0];
    const payload = data.subarray(1);

    profilerTick(`ws.in.${tagName(tag)}`, data.length);

    switch (tag) {
      case Tag.AUTH_OK:
        // Resolved by waitForTag. The payload is the server's capability
        // list; remember it so features negotiate instead of guessing.
        this._serverCaps = decodeAuthOk(payload);
        this.applyClientTelemetryCap();

        break;

      case Tag.DRIVE_SCHEMA:
        this.store
          .getClientDb()
          ?.cacheDriveSchema?.(payload)
          .catch(error =>
            console.warn('[WS] Could not cache drive schema', error),
          );
        break;

      case Tag.AGENT_LOG:
        // The local database verifies it. Nothing here does.
        if (!this.store.acceptAgentLogs) break;
        this.store
          .getClientDb()
          ?.receiveAgentLog?.(payload)
          .catch(error => console.warn('[WS] Could not keep a key log', error));
        break;

      case Tag.KEEPALIVE:
        // The echo of our liveness probe; `handleMessage` already noted the
        // arrival, which is all a keepalive is for.
        break;

      case Tag.ERROR: {
        const msg = decodeError(payload);
        if (!msg) break;

        // A clock that runs ahead is refused on every AUTH and COMMIT, one
        // that runs behind on every AUTH; adopt the server's time so the
        // retry, the reconnect and the outbox's retry pass.
        learnServerClock(msg.message, this.serverOrigin);

        // requestId 0 is the server's sentinel for connection-level errors
        // (e.g. AUTH failure) not tied to one specific pending GET/COMMIT —
        // `nextRequestId` starts at 1 and wraps back to 1, never 0, so this
        // is unambiguous. `if (msg.requestId)` used to treat 0 as falsy and
        // fall into the `else`, which only toasted the error — any pending
        // `waitForTag` (e.g. `authenticate()`'s AUTH_OK wait) was left to
        // hang until its own 30s internal timeout instead of failing
        // immediately on the error frame that already arrived.
        if (msg.requestId !== 0) {
          const read =
            takePending(this.pendingGets, msg.requestId) ??
            takePending(this.pendingGetManys, msg.requestId);

          const lateGet = this.lateGets.get(msg.requestId);

          if (read) {
            // Only per-entry refusals inside a GET_MANY_RESULT are retried.
            read.reject(getError(msg));
          } else if (lateGet !== undefined) {
            // The answer to a GET that already timed out: a refusal is the
            // truth, the timeout's "could not reach" was not.
            this.lateGets.delete(msg.requestId);
            this.store.applyLateReadError(lateGet, getError(msg));
          } else {
            const err = new AtomicError(
              msg.message,
              ErrorType.Server,
              msg.code,
            );
            // Let the outbox wait out a temporary refusal.
            err.retryAfterMs = busyRetryAfterMs(msg.message, msg.code);
            // The server answered this COMMIT with a no (see
            // `AtomicError.refusal`); the outbox decides if it is final.
            err.refusal = true;
            takePending(this.pendingCommits, msg.requestId)?.reject(err);
          }
        } else if (msg.code === ErrorCode.DEPRECATED_CLIENT) {
          // A notice, not a failure: the server says this client predates
          // `canonical-scheme` and will stop working in a coming release.
          // Nothing is pending on it, so neither `rejectAllPending` nor a
          // toast is right.
          console.warn(`[WS] ${msg.message}`);
        } else if (msg.code === ErrorCode.SYNC_REJECTED) {
          // Answers one SYNC_PUSH chunk. A later ACK for another chunk
          // must not revive this round.
          console.error('[WS] SYNC_PUSH rejected:', msg.message);
          const drive = this.driveFromRejection(msg.message);
          if (this.syncReply(drive))
            this.store.failDriveSync(drive, msg.message, msg.code);
        } else if (
          msg.code === ErrorCode.AUTH_REQUIRED ||
          msg.code === ErrorCode.UNAUTHORIZED_READ
        ) {
          // Session-level refusals of a single frame: a subscription or
          // push we sent without (enough) identity. The socket stays
          // open and every other pending request is unaffected, so
          // neither `rejectAllPending` nor a toast is right — an
          // anonymous viewer of a shared page would see one on every
          // navigation. Logged so it is diagnosable.
          // A pre-auth refusal carries the frame tag but no drive. The
          // connection cannot accept any of its pending uploads.
          if (
            msg.code === ErrorCode.AUTH_REQUIRED &&
            msg.message ===
              `AUTH required before frame 0x${Tag.SYNC_PUSH.toString(16)}`
          ) {
            // Which drive's reply this was is unknown, so the count of
            // replies still owed is too. Start this socket's rounds afresh.
            this.owedSyncReplies.clear();
            this.store.cancelActiveDriveSyncs(this.connection.signal);
          }

          // A refused probe or full SYNC has no SYNC_OK or final chunk.
          const drive = /^SYNC refused for (\S+): /.exec(msg.message)?.[1];
          const sync = drive ? this.syncReply(drive) : undefined;

          if (sync && isUnauthorized(this.hydratedResource(sync.drive)?.error))
            // The drive's own page already says there is no access; this only
            // adds that nothing in it is readable either.
            this.store.abandonDriveSync(sync);
          else if (sync)
            this.store.failDriveSync(sync.drive, msg.message, msg.code);

          // The drive itself was taken away, perhaps not everything in it.
          const revoked =
            /^SUB refused for (\S+): read access was removed/.exec(
              msg.message,
            )?.[1];
          if (
            revoked &&
            this._subscribedDrive &&
            this.store.normalizeSubject(revoked) ===
              this.store.normalizeSubject(this._subscribedDrive)
          )
            this.subscribeToDrive();
          console.warn('[WS] refused:', msg.message);
        } else if (
          msg.code === ErrorCode.UNKNOWN &&
          msg.message === 'Blob not found'
        ) {
          // Answers one BLOB_REQUEST. It names no hash, so `fetchBlobs`
          // ends by timeout and its caller sees what is missing. Everything
          // else pending on the socket is unaffected.
          console.warn('[WS]', msg.message);
        } else {
          this.rejectAllPending(msg.message);
          this.store.notifyError(msg.message);
        }

        break;
      }

      case Tag.COMMIT_OK: {
        // Either form: the full commit JSON a server sends a client that did
        // not ask for slim acks, or the bare commit id this client asks for
        // in its HELLO. In both cases the caller gets the commit it signed,
        // carrying the server's id — the only thing it did not already have.
        const msg = decodeCommitOk(payload);

        if (!msg) {
          const raw = decodeCommit(payload);
          const pending =
            raw && takePending(this.pendingCommits, raw.requestId);
          pending?.reject(
            new AtomicError('Malformed COMMIT_OK frame', ErrorType.Server),
          );
          break;
        }

        if (msg.paceMs !== undefined) {
          this.store.reportServerPace(msg.paceMs);
        }

        const pending = takePending(this.pendingCommits, msg.requestId);
        if (!pending) break;

        try {
          const created = msg.commitJson
            ? parseCommitJSON(msg.commitJson)
            : ({ ...pending.commit, id: msg.commitId } as Commit);
          pending.resolve(created);
        } catch (e) {
          pending.reject(
            e instanceof Error
              ? e
              : new AtomicError(String(e), ErrorType.Server),
          );
        }

        break;
      }

      case Tag.CHALLENGE:
        this._challengeNonce = decodeChallenge(payload);
        break;

      case Tag.SYNC_RESEND: {
        // The hash-first probe missed: send the full version vector.
        const drive = decodeSyncResend(payload);
        const sync = drive ? this.syncReply(drive) : undefined;
        if (sync) this.sendFullSyncState(sync);
        break;
      }

      case Tag.EPHEMERAL: {
        // Live collaboration, relayed by the server without inspection:
        // each kind fans out to its own subscriber map on the store.
        const msg = decodeEphemeral(payload);
        if (!msg) break;

        switch (msg.kind) {
          case EphemeralKind.DOC:
            this.store.__handleLoroSyncMessage(msg.subject, msg.payload);
            break;
          case EphemeralKind.LORO:
            this.store.__handleLoroEphemeralMessage(msg.subject, msg.payload);
            break;
          case EphemeralKind.PRESENCE:
            this.store.__handlePresenceMessage(msg.subject, msg.payload);
            break;
          default:
            break;
        }

        break;
      }

      case Tag.UPDATE: {
        const msg = decodeUpdate(payload);

        if (!msg) break;

        const pending = takePending(this.pendingGets, msg.requestId);
        const resource = this.applyUpdate(msg, !!pending);
        if (!resource) break;

        if (pending) pending.resolve(resource);
        else this.checkForMissingBlobs(resource);

        break;
      }

      case Tag.GET_MANY_RESULT: {
        const msg = decodeGetManyResult(payload);
        if (!msg) break;
        const pending = takePending(this.pendingGetManys, msg.requestId);
        if (!pending) break;

        // Each entry is the frame a single GET would have been answered
        // with, so it takes the same path: hydrate through `applyIncoming`,
        // or classify the ERROR. Positional: the server keeps request order.
        const results = pending.subjects.map((subject, index) => {
          const frame = msg.frames[index];

          if (!frame) {
            return new AtomicError(
              `GET_MANY answered nothing for ${subject}`,
              ErrorType.Server,
            );
          }

          const inner = frame.subarray(1);

          if (frame[0] === Tag.UPDATE) {
            const update = decodeUpdate(inner);

            if (!update) {
              return new AtomicError(
                `Malformed UPDATE for ${subject}`,
                ErrorType.Server,
              );
            }

            return (
              this.applyUpdate(update, true) ??
              new AtomicError(`Could not store ${subject}`, ErrorType.Server)
            );
          }

          const error = frame[0] === Tag.ERROR ? decodeError(inner) : undefined;

          return error
            ? getError(error)
            : new AtomicError(
                `Unexpected ${tagName(frame[0])} entry for ${subject}`,
                ErrorType.Server,
              );
        });
        // The server stopped fetching at its byte budget: the subject itself
        // is fine, so ask for it alone rather than surface the refusal.
        pending.resolve(
          Promise.all(
            results.map((result, index) =>
              result instanceof AtomicError &&
              result.code === ErrorCode.RESULT_TOO_LARGE
                ? this.fetch(pending.subjects[index]).catch((e: unknown) =>
                    asError(e),
                  )
                : result,
            ),
          ),
        );

        break;
      }

      case Tag.DESTROY: {
        const { subject, destroyedAt } = decodeDestroy(payload);

        if (subject) {
          this.store.removeResource(subject, true, destroyedAt);
        }

        break;
      }

      case Tag.SYNC_OK: {
        const msg = decodeSyncOk(payload);

        if (!msg) break;
        const sync = this.syncReply(msg.drive);
        if (!sync) break;
        sync.probe = undefined;
        if (sync.uploads === 'probe') sync.uploads = 0;
        else if (typeof sync.uploads === 'number' && sync.uploads > 0)
          sync.uploads--;
        this.finishIfReady(sync);

        break;
      }

      case Tag.SYNC_DIFF: {
        const msg = decodeSyncDiff(payload);

        if (msg && msg.push.length > 0) {
          this._incomingPulls.set(msg.drive, {
            since: nowMs(),
            signal: this.connection.signal,
          });
        }

        if (msg) {
          const sync = this.syncReply(msg.drive);
          if (sync)
            this.handleSyncDiff(msg, sync).catch(e => this.syncFailed(sync, e));
        }

        break;
      }

      case Tag.SYNC_PUSH: {
        const msg = decodeSyncPush(payload);

        if (msg?.last) this._incomingPulls.delete(msg.drive);

        if (msg) {
          // The server pushes only after this round's SYNC_DIFF. Chunks
          // that follow an earlier round's diff are left for the next sync.
          const sync = this.activeSync(msg.drive);
          if (!sync || sync.uploads === 'probe') break;
          sync.pulling = true;
          sync.count += msg.entries.length;

          // Per-entry `getResourceLoading + importLoroUpdate +
          // setSource + addResources({skipCommitCompare:true})`
          // collapsed into one `applyIncoming` call per entry.
          // The chunked-final-chunk drive-sync signal stays here.
          // Resources nobody holds in memory go straight to the database
          // worker, which merges and stores them without this thread building
          // each one (a cold pull of 10k resources kept the main thread busy
          // for 30 s doing that). Whatever a screen asks for later is read
          // from the database. Held resources take the normal path, so a view
          // that is waiting on one still gets it.
          const workerDb = this.store.getClientDb();
          let entries = msg.entries;

          // Only for a real pull. A handful of resources arriving is a live
          // change that mounted views are waiting on, so it takes the path
          // that announces each one.
          if (
            entries.length >= BULK_PULL_MIN_ENTRIES &&
            typeof workerDb?.applyStateUpdates === 'function' &&
            !workerDb.initError
          ) {
            const direct = entries.filter(
              e => !this.store.resources.has(e.subject),
            );

            if (direct.length > 0) {
              entries = entries.filter(e =>
                this.store.resources.has(e.subject),
              );
              this.scheduleBackgroundImport();
              sync.bulk = true;
              sync.direct ??= new Set();
              for (const e of direct) sync.direct.add(e.subject);
              sync.writes.push(
                workerDb
                  .applyStateUpdates(
                    direct.map(e => e.subject),
                    direct.map(e => e.loroBytes),
                  )
                  .catch(e => this.syncFailed(sync, e)),
              );
            }
          }

          for (const { subject, loroBytes } of entries) {
            sync.writes.push(
              this.store
                .applyDriveUpdate(subject, loroBytes)
                .catch(e => this.syncFailed(sync, e)),
            );
            const resource = this.hydratedResource(subject);
            if (resource) this.checkForMissingBlobs(resource);
          }

          // The signed envelopes of what was just applied, so History can
          // attribute it locally. Verified in WASM before being kept; a
          // client without a database simply asks the server later.
          if (msg.envelopes.length > 0) {
            const clientDb = this.store.getClientDb();

            // Not every client-db implementation carries envelope import;
            // one that doesn't simply asks the server for attribution later.
            if (typeof clientDb?.importEnvelopes === 'function') {
              this.queueEnvelopeImport(msg.envelopes);
            }
          }

          if (msg.last) void this.finishPull(sync);
        }

        break;
      }

      case Tag.BLOB_REQUEST: {
        const hash = decodeBlobRequest(payload);

        if (hash) {
          const clientDb = this.store.getClientDb();

          if (clientDb) {
            const current = this.connectionGuard();
            clientDb.getBlob(hash).then(bytes => {
              if (current() && bytes) {
                this.sendBinary(encodeBlobResponse(hash, bytes));
              }
            });
          }
        }

        break;
      }

      case Tag.BLOB_RESPONSE: {
        const resp = decodeBlobResponse(payload);

        if (resp) {
          const key = bytesToHex(resp.hash);
          const waiters = this.blobWaiters.get(key);

          this.blobWaiters.delete(key);
          // Bytes nobody asked for have no receiving database.
          if (waiters) for (const receive of waiters) receive(resp.bytes);
        }

        break;
      }

      default:
        break;
    }

    // Emit raw tag for waitForTag listeners
    this.tagListeners.forEach((cb, t) => {
      if (t === tag) {
        cb();
        this.tagListeners.delete(t);
      }
    });
  }

  /** Handle the text frames that are still text: the `RBSR_ITEMS` inventory
   *  and `INDEX_STATUS`. Loro and presence updates arrive as binary
   *  `EPHEMERAL` since 2026-09-04. */
  private handleText(text: string) {
    if (this.debug) {
      console.debug(`[WS] handleText: ${text.slice(0, 100)}...`);
    }

    // Prefix lengths include the trailing space delimiter. Match the
    // exact length sent by `sendText(prefix, payload)` which writes
    // `${prefix} ${payload}`.
    if (text.startsWith('INDEX_STATUS ')) {
      const json = text.slice('INDEX_STATUS '.length);

      try {
        const parsed = JSON.parse(json) as { drive: string; indexing: boolean };
        this.store.__notifyIndexingStatus(parsed.drive, parsed.indexing);
      } catch {
        console.warn('Invalid INDEX_STATUS message:', json);
      }
    } else if (text.startsWith('RBSR_ITEMS ')) {
      try {
        const { items } = JSON.parse(text.slice('RBSR_ITEMS '.length)) as {
          items: Array<[string, Array<[string, number]>]>;
        };
        const parsed: DriveItem[] = items.map(([subject, pairs]) => ({
          subject,
          vv: Object.fromEntries(pairs),
        }));
        this._inventoryQueue.shift()?.(parsed);
      } catch (e) {
        console.warn('Invalid RBSR_ITEMS message:', e);
      }
    }
  }

  /** Subscribe to the current drive for live commit fan-out (UPDATE/DESTROY).
   *  Sent for authenticated AND anonymous connections — the server gates the
   *  subscription on read access, so a public drive is delivered to anyone and
   *  a private one is rejected. Also sent when the drive itself is known to be
   *  unreadable: whoever may read a folder in it gets the changes in that
   *  folder (#2995). No-op with no drive set or a closed socket. Idempotent:
   *  the server dedups repeat SUBs for a drive. */
  public subscribeToDrive(): void {
    if (this.readyState !== WebSocket.OPEN) {
      return;
    }

    const drive = this.store.getDrive();

    // Switching drives: stop the old drive's fan-out first. Until 2026-09
    // the old subscription stayed registered for the life of the socket, so
    // every drive ever opened in a session kept pushing its commits here.
    if (this._subscribedDrive && this._subscribedDrive !== drive) {
      this.unsubscribeFromDrive(this._subscribedDrive);
      this._subscribedDrive = undefined;
    }

    // Unhosted drives are unknown to the server — a SUB would only
    // produce an error frame (and leak the drive subject).
    if (
      this.store.getAgent()?.subject &&
      this.authenticatedWith !== this.store.getAgent()?.subject
    )
      return;
    const knownError = drive ? this.hydratedResource(drive)?.error : undefined;
    // Onboarding can name a key-derived home whose data has not arrived yet.
    // A prior read already established that this server cannot subscribe it.
    if (isNotFound(knownError)) return;
    if (drive && this.awaitingDriveGenesis(drive)) return;

    if (drive && this.store.isLiveSyncedDrive(drive)) {
      this.sendBinary(encodeSub(this.wireSubject(drive)));
      this._subscribedDrive = drive;
    }
  }

  /** A SUB only enables future updates; it does not reconcile existing data.
   * Drive selection and sign-in can happen on an already-open socket, without
   * running handleOpen's initial sync. Reconcile only a drive we could subscribe
   * under the current identity; never upload unhosted drives. */
  private async reconcileSubscribedDrive(): Promise<void> {
    const drive = this.store.getDrive();
    if (
      this._closed ||
      this.readyState !== WebSocket.OPEN ||
      !drive ||
      this._subscribedDrive !== drive ||
      !this.store.isLiveSyncedDrive(drive) ||
      (this.store.getAgent()?.subject &&
        this.authenticatedWith !== this.store.getAgent()?.subject)
    )
      return;

    await this.startVVSync(drive);
  }

  /** Agent profiles are public resources outside the reader's active drive. */
  public subscribeAgentProfile(subject: string): void {
    if (!isAgentSubject(subject) || this.readyState !== WebSocket.OPEN) return;
    if (!this.store.isLiveSyncedSubject(subject)) return;
    if (
      this.store.getAgent()?.subject &&
      this.authenticatedWith !== this.store.getAgent()?.subject
    )
      return;
    const resource = this.store.resources.get(subject);
    if (
      resource?.new ||
      isNotFound(resource?.error) ||
      isUnauthorized(resource?.error)
    )
      return;
    this.sendBinary(encodeSub(this.wireSubject(subject)));
  }

  /** A `SUB` for one resource, held via {@link Store.subscribeLive}.
   *  The server refuses a SUB for what the reader cannot read yet (a drive not
   *  created, or whose genesis it has not acknowledged), and that refusal is
   *  logged as a warning. So the SUB waits until the resource is known to be
   *  readable; {@link retryLiveSubscription} sends it then. */
  public subscribeResource(subject: string): void {
    if (this.readyState !== WebSocket.OPEN) return;
    if (!this.store.isLiveSyncedSubject(subject)) return;
    if (
      this.store.getAgent()?.subject &&
      this.authenticatedWith !== this.store.getAgent()?.subject
    )
      return;
    if (!this.store.isLiveSyncedDrive(subject)) return;
    const resource = this.hydratedResource(subject);
    if (
      !resource ||
      resource.loading ||
      isNotFound(resource.error) ||
      isUnauthorized(resource.error) ||
      this.awaitingDriveGenesis(subject)
    )
      return;
    if (this._liveSent.has(subject)) return;
    this._liveSent.add(subject);
    this.sendBinary(encodeSub(this.wireSubject(subject)));
  }

  /** Called when a resource changes: sends the held SUB that was waiting for it. */
  private retryLiveSubscription(subject: string): void {
    if (
      this.store.liveSubjects.has(subject) &&
      !this._liveSent.has(subject) &&
      this.store.getWebSocketForSubject(subject) === this
    ) {
      this.subscribeResource(subject);
    }
  }

  public unsubscribeResource(subject: string): void {
    this._liveSent.delete(subject);
    if (this.readyState !== WebSocket.OPEN) return;
    // The drive-wide SUB owns this subject; UNSUB would cancel it.
    if (
      this._subscribedDrive &&
      this.store.normalizeSubject(subject) ===
        this.store.normalizeSubject(this._subscribedDrive)
    )
      return;
    this.sendBinary(encodeUnsub(this.wireSubject(subject)));
  }

  public unsubscribeAgentProfile(subject: string): void {
    if (!isAgentSubject(subject) || this.readyState !== WebSocket.OPEN) return;
    this.sendBinary(encodeUnsub(this.wireSubject(subject)));
  }

  private reSubscribeAll(): void {
    // Drive-wide live subscription. Previously sent only inside
    // `authenticate()`, so an anonymous session never subscribed at all.
    this.subscribeToDrive();

    for (const subject of this.store.subscribers.keys()) {
      if (this.store.getWebSocketForSubject(subject) === this) {
        this.subscribeAgentProfile(subject);
      }
    }

    this._liveSent.clear();

    for (const subject of this.store.liveSubjects.keys()) {
      if (this.store.getWebSocketForSubject(subject) === this) {
        this.subscribeResource(subject);
      }
    }

    // Loro and presence subscriptions carry an identity (peers see who
    // is editing), so the server refuses them before AUTH with
    // `AUTH_REQUIRED`. Don't send them for a session without an agent;
    // `authenticate()` calls back in here once one is set.
    if (!this.store.getAgent()) {
      return;
    }

    for (const subject of this.store.getLoroSyncSubjects()) {
      this.subscribeLoroSync(subject);
    }

    for (const drive of this.store.getIndexSubscriptions()) {
      this.subscribeIndexStatus(drive);
    }

    for (const drive of this.store.getPresenceSubjects()) {
      if (this.store.isLiveSyncedDrive(drive)) this.subscribePresence(drive);
    }

    // The fresh connection's server-side presence cache is empty; announce
    // ourselves again so peers (and the cache) pick us up immediately
    // instead of after the next heartbeat.
    this.store.__rebroadcastPresence();
  }

  // ---- Private: connection lifecycle ----

  /**
   * Start the liveness timer for the current socket. Only probes a server
   * that advertised `keepalive` (older servers do not echo the frame, and a
   * probe that is never answered would make an idle socket look dead every
   * `LIVENESS_PROBE_TIMEOUT_MS`). Anonymous sessions never authenticate, so they
   * learn no capabilities and keep the pre-2026-09 reactive behaviour.
   */
  private startLiveness() {
    this.stopLiveness();
    this._lastFrameAt = Date.now();
    this._probeSentAt = undefined;
    this._livenessTimer = setInterval(() => {
      if (this.readyState !== WebSocket.OPEN) return;
      if (!this._serverCaps.includes('keepalive')) return;

      const now = Date.now();
      const action = livenessAction(
        now - this._lastFrameAt,
        this._probeSentAt === undefined ? undefined : now - this._probeSentAt,
      );

      if (action === 'probe') {
        this._probeSentAt = now;
        this.sendBinary(encodeKeepalive());
      } else if (action === 'close') {
        console.warn(
          `[WS] keepalive probe unanswered for ${LIVENESS_PROBE_TIMEOUT_MS}ms; closing so the reconnect loop takes over`,
        );
        this.stopLiveness();
        // Closing fires the `close` handler, which reports disconnection,
        // fails pending requests, and schedules the reconnect.
        this.ws.close();
      }
    }, LIVENESS_CHECK_MS);
  }

  private stopLiveness() {
    if (this._livenessTimer !== undefined) {
      clearInterval(this._livenessTimer);
      this._livenessTimer = undefined;
    }
  }

  private handleOpen() {
    perfMark('ws.open');
    // Introduce ourselves: the capabilities this client speaks (a slim
    // COMMIT_OK, for one). A server that predates client HELLOs drops the
    // frame unread.
    const caps = this.store.acceptAgentLogs
      ? [...CLIENT_CAPABILITIES, CAP_AGENT_LOG]
      : CLIENT_CAPABILITIES;
    this.sendBinary(encodeHello(CLIENT_HELLO_NAME, caps));
    this.startLiveness();

    const doSync = async () => {
      const dirtyClose = perfSpan('ws.syncDirtyResources');
      // Drain the outbox; failures are recorded per-entry inside
      // the outbox itself, so a thrown drain doesn't prevent VV
      // sync from running.
      await this.store.syncDirtyResources().catch(() => undefined);
      dirtyClose();
      // Refetch resources whose offline state needs a server check
      // (errored-offline, stuck-loading). Runs AFTER drain so any
      // queued commits land before we ask the server for the
      // current state of those subjects — otherwise the refetch
      // pulls the pre-drain snapshot and the UI flickers back to
      // the offline-stale view.
      this.store.refetchOfflineErroredResources();

      const drive = this.store.getDrive();

      // No drive selected (e.g. anon share-link cold open, fresh
      // /app/welcome before the user picks a drive): there's
      // nothing to VV-sync. The server's `collect_drive_subjects`
      // on a bare host URL used to walk every resource in the
      // store and starved the per-conn actor for seconds (see the
      // `anon_ws_get_during_sync_vv_is_fast` bench in
      // `server/tests/ws_get_unauthorized_latency.rs`).
      // Unhosted drives never reconcile with a server: a SYNC would
      // upload the whole local drive's version state for nothing.
      if (
        this.store.getAgent()?.subject &&
        this.authenticatedWith !== this.store.getAgent()?.subject
      )
        return;

      if (drive && this.store.isLiveSyncedDrive(drive)) {
        await this.startVVSync(drive);
      }
    };

    if (this.store.getAgent()?.subject) {
      const authClose = withClientOp(perfSpan('ws.authenticate'), 'ws.auth');
      // A refusal for a clock that runs ahead or behind has already taught
      // `getTimestampNow` this server's time (see the ERROR frame handler),
      // so one more attempt signs a timestamp the server accepts. Only one:
      // a server whose clock keeps moving must not get a loop of proofs.
      const authenticateOnce = () =>
        this.authenticate().catch(e => {
          if (this._closed || !isClockRefusal(e)) throw e;

          return this.authenticate();
        });
      authenticateOnce()
        .then(() => {
          authClose('ok');
          if (this._closed) return;
          // Only flip `_serverConnected` AFTER AUTH_OK arrives. See the
          // comment in the `open` handler above for the race this closes.
          this.reportConnected(true);
          // Re-run subscriptions AFTER the connected flag flips. The
          // AUTH_OK handler already called reSubscribeAll(), but that runs
          // with `_serverConnected` still false — a subscription created
          // between that call and this flip (e.g. the presence manager
          // mounting during a slow cold load) would be silently skipped
          // and never retried. Duplicate subscribe frames are idempotent
          // server-side.
          this.reSubscribeAll();
        })
        .then(doSync)
        .catch(e => {
          authClose({ err: String(e) });
          if (this._closed || e instanceof RequestCancelledError) return;
          console.error('Auth error:', e);
          // Auth failed (timeout, server rejection, socket closed mid-
          // handshake). The socket itself may still be open — surface
          // the connected state anyway so the UI can present a real
          // error instead of staying stuck in a "connecting" limbo. The
          // pending GETs already rejected via `rejectAllPending` if the
          // socket died; if it's still up, subsequent fetches will fail
          // unauthenticated and surface a 401 error to the user.
          this.reportConnected(true);
        });
    } else {
      // No agent to authenticate — the socket is open and we're ready
      // to serve anonymous fetches. Flip immediately.
      this.reportConnected(true);
      this.reSubscribeAll();
      doSync().catch(() => undefined);
    }
  }

  /** A local save can finish before its genesis is acknowledged by the server.
   * ResourceSaved retries subscription after that acknowledgement arrives. */
  private awaitingDriveGenesis(drive: string): boolean {
    return !!(
      this.hydratedResource(drive)?.hasPendingGenesis ||
      this.store.outbox.getEntry(drive)?.signedGenesis
    );
  }

  private canAutomaticallySyncDrive(drive: string): boolean {
    return (
      this.store.isLiveSyncedDrive(drive) &&
      !isNotFound(this.hydratedResource(drive)?.error)
    );
  }

  private activeSync(drive: string): DriveSyncSession | undefined {
    const sync = this.store.activeDriveSync(drive);

    return sync?.signal && sync.signal !== this.connection.signal
      ? undefined
      : sync;
  }

  /** Replies the server still owes on this socket, per drive: one for each
   *  SYNC (probe or full state) and one for each SYNC_PUSH chunk we sent.
   *  The server answers them in order, but `SYNC_OK` carries no request id,
   *  so a new round skips the replies owed to earlier rounds (see `skip`). */
  private owedSyncReplies = new Map<string, number>();

  private syncKey(drive: string): string {
    return drive ? this.store.normalizeSubject(drive) : '';
  }

  /** Send frames that each get one reply (`SYNC_OK`, `SYNC_RESEND`,
   *  `SYNC_DIFF` or a refusal). Counted only once they are on the socket. */
  private sendSyncFrame(drive: string, ...frames: Uint8Array[]): void {
    const key = this.syncKey(drive);

    for (const frame of frames) {
      this.sendBinary(frame);
      this.owedSyncReplies.set(key, (this.owedSyncReplies.get(key) ?? 0) + 1);
    }
  }

  /** One reply for `drive` arrived. Returns the round it answers, or nothing
   *  when it answers an earlier, abandoned round on this socket. */
  private syncReply(drive: string): DriveSyncSession | undefined {
    const key = this.syncKey(drive);
    const owed = this.owedSyncReplies.get(key) ?? 0;

    if (owed > 1) this.owedSyncReplies.set(key, owed - 1);
    else this.owedSyncReplies.delete(key);

    const sync = this.activeSync(drive);
    if (!sync) return undefined;

    if (sync.skip > 0) {
      sync.skip--;

      return undefined;
    }

    return sync;
  }

  private syncFailed(sync: DriveSyncSession, error: unknown): void {
    if (this.activeSync(sync.drive) === sync) {
      this.store.failDriveSync(sync.drive, String(error));
    }
  }

  private finishIfReady(sync: DriveSyncSession): void {
    if (this.activeSync(sync.drive) !== sync) return;
    if (sync.uploads !== 0 || sync.pulling) return;
    this.store.finishDriveSync(sync.drive, sync.count, Date.now());
  }

  private async finishPull(sync: DriveSyncSession): Promise<void> {
    const db = this.store.getClientDb();

    try {
      await Promise.all(sync.writes);
      if (this.activeSync(sync.drive) !== sync) return;
      await db?.flush?.();
      if (this.activeSync(sync.drive) !== sync) return;
      sync.pulling = false;

      // A screen may have opened one of these after its chunk went to the
      // worker and before the worker stored it: that copy is the older state,
      // and the worker announces nothing. Collections are told below.
      const opened = [...(sync.direct ?? [])].filter(s =>
        this.store.resources.has(s),
      );

      if (opened.length) await this.store.mergeFromLocalDatabase(opened);
      if (this.activeSync(sync.drive) !== sync) return;
      if (sync.bulk) this.store.notifyBulkApplied();
      this.finishIfReady(sync);
    } catch (e) {
      this.syncFailed(sync, e);
    }
  }

  private pendingEnvelopes: Array<{ subject: string; json: string }> = [];
  private envelopeDrain: ReturnType<typeof setTimeout> | undefined;
  private backgroundContext: BackgroundDatabaseContext | undefined;
  private backgroundRun:
    | {
        context: BackgroundDatabaseContext;
        promise: Promise<void>;
        followUp: boolean;
      }
    | undefined;

  private backgroundIsCurrent(context: BackgroundDatabaseContext): boolean {
    return (
      this.backgroundContext === context &&
      !context.signal.aborted &&
      this.readyState === WebSocket.OPEN &&
      this.store.getClientDb() === context.db &&
      this.store.getAgent()?.subject === context.agent
    );
  }

  private backgroundDatabaseOpen(context: BackgroundDatabaseContext): boolean {
    return context.db.isOpen !== false;
  }

  private discardBackground(
    context: BackgroundDatabaseContext | undefined,
  ): void {
    context?.stopWaiting?.();
    if (context !== this.backgroundContext) return;
    clearTimeout(this.envelopeDrain);
    this.pendingEnvelopes = [];
    this.backgroundContext = undefined;
  }

  private currentBackground(): BackgroundDatabaseContext | undefined {
    if (
      this.backgroundContext &&
      !this.backgroundIsCurrent(this.backgroundContext)
    ) {
      this.discardBackground(this.backgroundContext);
    }

    const db = this.store.getClientDb();
    if (!db || this._closed || this.readyState !== WebSocket.OPEN) return;
    this.backgroundContext ??= {
      db,
      agent: this.store.getAgent()?.subject,
      signal: this.connection.signal,
    };

    return this.backgroundContext;
  }

  /** A pending open is not server-only mode. Keep work for this database and
   * resume on its actual open; close/replacement removes every listener. */
  private waitForBackgroundDatabase(context: BackgroundDatabaseContext): void {
    if (
      context.db.openState === 'unavailable' ||
      context.db.unsupportedEnvironment
    ) {
      this.discardBackground(context);

      return;
    }

    if (context.stopWaiting) return;
    let offOpen: (() => void) | undefined;

    const stop = () => {
      offOpen?.();
      offStatus();
      offAgent();
      context.signal.removeEventListener('abort', abandoned);
      context.stopWaiting = undefined;
    };

    const abandoned = () => this.discardBackground(context);

    const changed = () => {
      if (!this.backgroundIsCurrent(context)) {
        abandoned();
      } else if (context.db.isOpen) {
        stop();
        this.scheduleBackgroundImport();
      }
    };

    const offStatus = this.store.on(StoreEvents.SyncStatusChanged, changed);
    const offAgent = this.store.on(StoreEvents.AgentChanged, changed);
    context.stopWaiting = stop;
    offOpen = context.db.onOpenStateChange?.(open => {
      if (!open) abandoned();
      else changed();
    });
    context.signal.addEventListener('abort', abandoned, { once: true });
  }

  /** Keep the signed envelopes of pulled resources, a slice at a time. Each is
   *  verified (a signature check in WASM, about 2 ms), which for a 10k drive
   *  held the database worker for about 19 s in the middle of the pull, with
   *  the pulled resources queued behind it. History attribution is the only
   *  thing waiting on them, so they go in once the pull goes quiet, in slices
   *  the worker can interleave reads between. */
  private queueEnvelopeImport(
    envelopes: Array<{ subject: string; json: string }>,
  ): void {
    if (!this.currentBackground()) return;
    this.pendingEnvelopes.push(...envelopes);
    this.scheduleBackgroundImport();
  }

  /** Run the envelope and search indexing once pulls go quiet. */
  private scheduleBackgroundImport(): void {
    const context = this.currentBackground();
    if (!context) return;
    clearTimeout(this.envelopeDrain);
    this.envelopeDrain = setTimeout(() => {
      if (!this.backgroundIsCurrent(context)) {
        this.discardBackground(context);

        return;
      }

      void this.drainBackground();
    }, 2000);
  }

  private drainBackground(): Promise<void> {
    const context = this.currentBackground();
    if (!context) return Promise.resolve();

    if (this.backgroundRun?.context === context) {
      this.backgroundRun.followUp = true;

      return this.backgroundRun.promise;
    }

    const promise = this.runBackground(context).finally(() => {
      if (this.backgroundRun?.context === context) {
        const followUp = this.backgroundRun.followUp;
        this.backgroundRun = undefined;
        if (followUp && this.backgroundIsCurrent(context))
          this.scheduleBackgroundImport();
      }
    });
    this.backgroundRun = { context, promise, followUp: false };

    return promise;
  }

  private async runBackground(
    context: BackgroundDatabaseContext,
  ): Promise<void> {
    if (
      context.db.openState === 'unavailable' ||
      context.db.unsupportedEnvironment
    ) {
      this.discardBackground(context);

      return;
    }

    if (context.db.isOpen === false) {
      this.waitForBackgroundDatabase(context);

      return;
    }

    // Lightweight server-only implementations may expose only initError.
    if (context.db.initError) {
      this.discardBackground(context);

      return;
    }

    if (await this.drainEnvelopes(context))
      await this.drainSearchIndex(context);
  }

  /** Index pulled resources in slices, only after this identity's DB opens. */
  private async drainSearchIndex(
    context: BackgroundDatabaseContext,
  ): Promise<void> {
    const clientDb = context.db;

    if (typeof clientDb.indexPendingSearch !== 'function') return;

    while (this.backgroundIsCurrent(context)) {
      let done = 0;

      try {
        if (!this.backgroundDatabaseOpen(context)) {
          this.waitForBackgroundDatabase(context);

          return;
        }

        done = await clientDb.indexPendingSearch(SEARCH_INDEX_SLICE);
      } catch (e) {
        if (!this.backgroundIsCurrent(context)) return;
        if (!this.backgroundDatabaseOpen(context))
          this.waitForBackgroundDatabase(context);
        else console.warn('[WS] search indexing failed:', e);

        return;
      }

      if (done === 0) return;
    }
  }

  private async drainEnvelopes(
    context: BackgroundDatabaseContext,
  ): Promise<boolean> {
    const clientDb = context.db;

    while (this.pendingEnvelopes.length > 0 && clientDb.importEnvelopes) {
      if (!this.backgroundIsCurrent(context)) return false;

      if (!this.backgroundDatabaseOpen(context)) {
        this.waitForBackgroundDatabase(context);

        return false;
      }

      // Do not remove a slice until it was imported. A short read fallback
      // or leader handoff must not silently throw away queued attribution.
      const slice = this.pendingEnvelopes.slice(0, ENVELOPE_SLICE);

      try {
        await clientDb.importEnvelopes(slice);
      } catch (e) {
        if (!this.backgroundIsCurrent(context)) return false;
        if (!this.backgroundDatabaseOpen(context))
          this.waitForBackgroundDatabase(context);
        else console.warn('[WS] envelope import failed:', e);

        return false;
      }

      if (!this.backgroundIsCurrent(context)) return false;
      this.pendingEnvelopes.splice(0, slice.length);
    }

    return this.backgroundIsCurrent(context);
  }

  /** A probe and all its replies share one round per drive. SYNC_OK has
   * no request id, so a second caller must not start another exchange. */
  private async startVVSync(drive: string, explicit = false): Promise<void> {
    const running = this.activeSync(drive);
    if (running) return running.started;
    if (!explicit && !this.canAutomaticallySyncDrive(drive)) return;
    if (this.awaitingDriveGenesis(drive) || this.readyState !== WebSocket.OPEN)
      return;
    if (this.store.getClientDb()?.initError) return;

    const sync = this.store.startDriveSync(drive, {
      signal: this.connection.signal,
      skip: this.owedSyncReplies.get(this.syncKey(drive)) ?? 0,
    });
    sync.started = this.sendProbe(sync, explicit);

    return sync.started;
  }

  private async sendProbe(
    sync: DriveSyncSession,
    explicit: boolean,
  ): Promise<void> {
    const { drive } = sync;
    const connected = this.connectionGuard();
    const current = () => connected() && this.activeSync(drive) === sync;

    // Reading every version vector of a large drive keeps the local database
    // worker busy for a second or more, and everything the screen is waiting
    // for is read through that same worker. The probe is background work, so
    // the first reads go first.
    // Only a drive that was large last time has anything to wait for; a small
    // one is reconciled at once, so a change made elsewhere shows up promptly.
    const delay =
      rememberedDriveSize(drive) >= LARGE_DRIVE_ENTRIES
        ? WSClient.syncProbeDelayMs
        : 0;

    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));

    if (!current()) return this.store.abandonDriveSync(sync);

    const close = perfSpan('ws.computeDriveSyncState');

    try {
      // Hash-first: compute our state (needed for the hash) but send only the
      // hash as a probe. In the common "nothing changed" case the server
      // answers SYNC_OK and we never transmit the O(drive-size) version vector.
      // On a mismatch the server replies `SYNC_RESEND` and
      // `sendFullSyncState` sends the state stashed here.
      // A server that speaks `sparse-sync` gets per-resource counters and the
      // version 2 hash; the dense matrix (resources x peers) is only built for
      // one that does not.
      const sparse = this._serverCaps.includes(CAP_SPARSE_SYNC);
      const localState = await this.store.computeDriveSyncState(drive, {
        sparse,
      });
      rememberDriveSize(
        drive,
        Object.keys(localState.vvs ?? localState.resources).length,
      );
      const renamed = Object.keys(localState.vvs ?? localState.resources).some(
        s => this.wireSubject(s) !== s,
      );
      const syncState = localState.vvs
        ? (() => {
            const vvs = this.wireSubjectMap(localState.vvs!);

            return { ...localState, vvs };
          })()
        : {
            ...localState,
            resources: this.wireSubjectMap(localState.resources),
          };

      if (renamed) {
        syncState.driveHash = syncState.vvs
          ? await canonicalDriveHashV2(syncState.vvs)
          : await canonicalDriveHash(syncState.resources);
      }

      close({
        resourceCount: Object.keys(syncState.vvs ?? syncState.resources).length,
      });
      if (!current() || (!explicit && !this.canAutomaticallySyncDrive(drive)))
        return this.store.abandonDriveSync(sync);
      sync.probe = syncState;
      const root = this.store.normalizeSubject(drive);
      sync.partial =
        !(this.wireSubject(drive) in (syncState.vvs ?? syncState.resources)) &&
        !this.store.isDrainOwned(root) &&
        !this.hydratedResource(drive)?.isReady();
      this.sendSyncFrame(
        drive,
        encodeSync(
          this.wireSubject(drive),
          syncState.driveHash,
          JSON.stringify({
            peers: [],
            resources: {},
            probe: true,
            ...(sparse ? { hv: 2 } : {}),
          }),
        ),
      );
      perfMark('ws.SYNC.probe.sent');
    } catch (e) {
      close({ err: String(e) });
      this.syncFailed(sync, e);
    }
  }

  /** Force a fresh version-vector reconcile of a single drive with the
   *  server. Used to promote a drive that was previously unhosted: the
   *  reconcile SYNC_PUSHes the drive's resources up (the server has none).
   *  No-op if the socket isn't open. */
  public async resyncDrive(drive: string): Promise<void> {
    if (this.readyState !== WebSocket.OPEN) return;

    await this.startVVSync(drive, true);
  }

  /** Respond to SYNC_RESEND: the probe's hash missed, so send the drive's
   *  full version vector (computed for the probe) and let the server diff it.
   */
  private sendFullSyncState(sync: DriveSyncSession): void {
    const { drive } = sync;
    if (!sync.probe) return;
    const pendingState = sync.probe;
    sync.probe = undefined;

    this.sendSyncFrame(
      drive,
      encodeSync(
        this.wireSubject(drive),
        pendingState.driveHash,
        JSON.stringify(
          pendingState.vvs
            ? { hv: 2, vvs: this.wireSubjectMap(pendingState.vvs) }
            : {
                peers: pendingState.peers,
                resources: this.wireSubjectMap(pendingState.resources),
              },
        ),
      ),
    );
  }

  /** Ask the server for the drive's inventory: every subject in `[lo, hi)`
   *  this agent may read, with its version vector. The wire frame keeps its
   *  `RBSR_ITEMS` name from the removed range reconcile. */
  public driveInventory(
    drive: string,
    lo: string,
    hi?: string,
  ): Promise<DriveItem[]> {
    return new Promise<DriveItem[]>((resolve, reject) => {
      if (this.readyState !== WebSocket.OPEN) {
        reject(new Error('WebSocket is not open'));

        return;
      }

      const timer = setTimeout(() => {
        const i = this._inventoryQueue.indexOf(settle);

        if (i >= 0) this._inventoryQueue.splice(i, 1);
        reject(new Error('RBSR_ITEMS timed out'));
      }, 10000);

      const settle = (items: DriveItem[]) => {
        clearTimeout(timer);
        resolve(items);
      };

      this._inventoryQueue.push(settle);
      this.ws.send(
        'RBSR_ITEMS ' +
          JSON.stringify({
            drive: this.wireSubject(drive),
            lo,
            hi: hi ?? null,
          }),
      );
    });
  }

  /**
   * Handle SYNC_DIFF: server tells us which resources differ.
   * We send Loro deltas for resources the server needs (pull list).
   *
   * For each `pull` subject we try the in-memory `Resource` first, then
   * fall back to the on-disk ClientDb snapshot. The fallback breaks the
   * "stale VV" stalemate where server thinks the client is ahead but
   * the client has only just opened the WS — none of those resources
   * are in `store.resources` yet, so the old in-memory-only loop sent
   * nothing back, the server stayed behind, and the next reconnect
   * re-issued the same diff forever.
   */
  private async handleSyncDiff(
    diff: {
      drive: string;
      pull: string[];
      push: string[];
      remove?: string[];
      pullFrom?: Record<string, Record<string, number>>;
      removeCommits?: Record<string, string>;
    },
    sync: DriveSyncSession,
  ) {
    sync.probe = undefined;
    sync.uploads = 'preparing';
    sync.pulling = diff.push.length > 0;
    const root = this.store.normalizeSubject(diff.drive);
    if (diff.push.some(s => this.store.normalizeSubject(s) === root))
      sync.partial = false;
    const connected = this.connectionGuard();
    const current = () => connected() && this.activeSync(diff.drive) === sync;
    if (!current()) return;
    const clientDb = this.store.getClientDb();

    for (const subject of diff.remove ?? []) {
      const envelope = diff.removeCommits?.[subject];

      // The clientDb applies this as a local-cache write (no signature or
      // rights check happens in the browser), so a failure here is a local
      // error, not a refusal. The server already decided the subject is
      // gone: fall through to the in-memory removal either way, otherwise
      // the resource stays rendered and is re-listed on every reconcile.
      if (envelope && clientDb) {
        try {
          await clientDb.applyCommit(envelope);
        } catch (e) {
          console.warn(
            '[WS] SYNC_DIFF remove envelope not applied:',
            subject,
            e,
          );
        }
      }

      if (!current()) return;
      const destroyedAt = envelope ? parseDestroyedAt(envelope) : undefined;

      this.store.removeResource(subject, true, destroyedAt);
    }

    const entries: Array<{ subject: string; loroBytes: Uint8Array }> = [];

    for (const remoteSubject of diff.pull) {
      const subject = this.store.normalizeSubject(remoteSubject);
      // F1 interim (planning/unified-sync.md): a subject with a pending
      // outbox entry is the drain's to deliver, as a signed commit. Pushing
      // its raw bytes here — from memory or, worse, the clientDb fallback
      // below — would race the drain with an unsigned write. The
      // `computeDriveSyncState` side already hides these subjects from the
      // version vector we send; this closes the other half, where the
      // server names them in `pull`.
      if (
        this.store.isDrainOwned(subject) ||
        this.store.isDrainOwned(remoteSubject)
      )
        continue;

      let loroBytes: Uint8Array | undefined;
      const serverVv = diff.pullFrom?.[remoteSubject];
      // The first state of an agent's profile is taken from that agent alone,
      // as a signed commit. A server without it skips it here every time.
      if (
        serverVv &&
        Object.keys(serverVv).length === 0 &&
        this.store.isOtherAgent(subject, this.store.getAgent())
      )
        continue;

      const memDoc = this.store.resources.get(subject)?.getLoroDoc?.();

      if (memDoc) {
        loroBytes = Resource.exportLoroBytesForSync(memDoc, serverVv);
      }

      if ((!loroBytes || loroBytes.length === 0) && clientDb) {
        try {
          const stored = await clientDb.getLoroSnapshot(subject);
          if (!current()) return;

          if (stored && stored.length > 0) {
            loroBytes = stored;
          }
        } catch {
          // skip
        }
      }

      if (loroBytes && loroBytes.length > 0) {
        entries.push({ subject, loroBytes });
      }
    }

    if (!current()) return;

    if (entries.length > 0) {
      // Our retained envelopes ride with the snapshots, so the server can
      // attribute history it never saw applied live.
      const envelopes = clientDb?.envelopesFor
        ? await clientDb.envelopesFor(entries.map(e => e.subject))
        : {};
      if (!current()) return;

      if (this.readyState !== WebSocket.OPEN) {
        return;
      }

      const frames = encodeSyncPushChunks(
        this.wireSubject(diff.drive),
        entries.map(entry => ({
          ...entry,
          subject: this.wireSubject(entry.subject),
        })),
        this.wireSubjectMap(envelopes),
      );
      sync.uploads = frames.length;
      sync.count += entries.length;
      this.sendSyncFrame(diff.drive, ...frames);
    } else {
      sync.uploads = 0;
    }

    this.finishIfReady(sync);
  }

  /** A continuation belongs to one socket and identity, including reconnects
   * to the same server/account. A later OPEN socket cannot revive old work.
   */
  private connectionGuard(): () => boolean {
    const { signal } = this.connection;
    const agent = this.store.getAgent()?.subject;
    const drive = this.store.getDrive();
    const db = this.store.getClientDb();
    const authenticatedWith = this.authenticatedWith;

    return () =>
      !signal.aborted &&
      this.readyState === WebSocket.OPEN &&
      this.store.getAgent()?.subject === agent &&
      this.store.getDrive() === drive &&
      this.store.getClientDb() === db &&
      this.authenticatedWith === authenticatedWith;
  }

  /** The drive a `SYNC_REJECTED` message is about. The server formats it
   *  as `SYNC_PUSH rejected for drive <drive>: <reason>`; when that shape
   *  is not recognised, fall back to the drive we are syncing. */
  private driveFromRejection(message: string): string {
    const match = /rejected for drive (\S+): /.exec(message);

    return match?.[1] ?? this.store.getDrive() ?? '';
  }

  private async checkForMissingBlobs(resource: Resource) {
    const blob = resource.get(BLOB);
    const chunks = resource.get(CHUNKS);
    const clientDb = this.store.getClientDb();

    if (typeof blob !== 'string' || !clientDb) return;

    let known = this.filesChecked.get(clientDb);
    if (!known) this.filesChecked.set(clientDb, (known = new Set()));
    // Looking for every chunk reads them all, and each change of the File
    // comes here.
    if (chunkHashes(chunks) && known.has(blob)) return;
    known.add(blob);

    const complete = await fetchFileBlobs(
      clientDb,
      blob,
      chunks,
      async hashes => {
        if (clientDb === this.store.getClientDb())
          await this.fetchBlobs(hashes);
      },
    ).catch(() => false);
    if (!complete) known.delete(blob);
  }

  private tagListeners = new Map<number, () => void>();
  private tagRejectors = new Set<(reason: Error) => void>();

  /** Wait for a specific WS tag (e.g. AUTH_OK) to arrive. Rejects when
   *  the underlying WebSocket closes/errors, or after `timeoutMs` if no
   *  matching frame arrives. A stressed atomic-server (8 workers, slow
   *  CI container, Rosetta-translated crypto) can legitimately take
   *  several seconds to respond to AUTH; the default 30s budget waits
   *  that out without leaving downstream callers hung forever. Without
   *  this, `ws.fetch` (which `await`s `authenticate()` before sending
   *  the GET frame) would hang indefinitely on a stalled handshake,
   *  ignoring its own REQUEST_TIMEOUT.
   *
   *  Pass `0` to disable the timeout. */
  private waitForTag(tag: number, timeoutMs = 30000): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.tagListeners.delete(tag);
              this.tagRejectors.delete(rejector);
              reject(
                new AtomicError(
                  `Timed out waiting ${timeoutMs}ms for WS tag ${tag}`,
                  ErrorType.Server,
                ),
              );
            }, timeoutMs)
          : undefined;

      const rejector = (err: Error) => {
        if (timer) clearTimeout(timer);
        this.tagListeners.delete(tag);
        this.tagRejectors.delete(rejector);
        reject(err);
      };

      this.tagRejectors.add(rejector);
      this.tagListeners.set(tag, () => {
        if (timer) clearTimeout(timer);
        this.tagRejectors.delete(rejector);
        resolve();
      });
    });
  }
}

/** Retire asynchronous work with its socket, even when the underlying signer
 * or database operation cannot itself be aborted. Consume late rejections too.
 */
function waitForConnection<T>(
  work: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    work.then(
      value => {
        signal.removeEventListener('abort', abort);
        resolve(value);
      },
      error => {
        signal.removeEventListener('abort', abort);
        reject(error);
      },
    );
  });
}
