/**
 * Client timing telemetry: how long the browser waits for the things a user
 * waits for, reported to the server so slow screens can be found in
 * production.
 *
 * Every operation of a kind in {@link ClientOpKind} (a resource fetch, a list
 * load and its split between server and local database, a commit's
 * acknowledgement, the local database worker's queue, long tasks) is counted
 * into a histogram bucket here, in memory, and the few slowest are kept with
 * their breakdown. About once a minute, and when the page is hidden, that is
 * sent to the server's `POST /telemetry/client` and reset.
 *
 * Nothing is ever sent unless {@link enableClientTelemetry} was called, which
 * the WebSocket client does only when the server's `AUTH_OK` lists the
 * `client-telemetry` capability: a server exports telemetry itself before it
 * asks for this, and a self-hosted server without it never receives a byte.
 *
 * A report holds operation kinds from the fixed list below, durations,
 * counts, the app version and a browser family. Never a subject, a URL,
 * content or an agent.
 */

/**
 * Upper bounds of the histogram buckets, in milliseconds; one more bucket
 * holds everything above the last. Must equal `DURATION_BOUNDARIES_MS` in
 * `server/src/telemetry.rs` (a server test checks).
 */
export const CLIENT_BUCKETS_MS = [
  1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000,
];

/** Operations a browser reports. Must match `OP_KINDS` in
 *  `server/src/handlers/client_telemetry.rs` (a server test checks). */
export type ClientOpKind =
  /** A WebSocket `GET` of one resource, until its answer. */
  | 'resource.fetch'
  /** A WebSocket `GET_MANY`, until its answer. */
  | 'resource.fetch_many'
  /** A WebSocket `GET` of a list (`/query`, `/search`, a collection). */
  | 'query.fetch'
  /** A collection page, from asking to having members, by any route. */
  | 'collection.load'
  /** The part of a collection page spent asking the server. */
  | 'collection.server'
  /** The part of a collection page spent asking the local database. */
  | 'collection.local'
  /** A commit sent over the WebSocket, until `COMMIT_OK` or an error. */
  | 'commit.ack'
  /** Time a local database call waited in the worker's queue. */
  | 'clientdb.queue'
  /** A local database call, from posting to its answer. */
  | 'clientdb.call'
  /** Opening the local database (its worker's `init`), counted apart from
   *  `clientdb.call` because it is a different thing to make faster. */
  | 'clientdb.open'
  /** The WebSocket `AUTH` handshake. */
  | 'ws.auth'
  /** A main-thread task over 50 ms (`PerformanceObserver` `longtask`). */
  | 'longtask';

const KINDS: readonly ClientOpKind[] = [
  'resource.fetch',
  'resource.fetch_many',
  'query.fetch',
  'collection.load',
  'collection.server',
  'collection.local',
  'commit.ack',
  'clientdb.queue',
  'clientdb.call',
  'clientdb.open',
  'ws.auth',
  'longtask',
];

/** Where a slow operation's time went, in milliseconds unless said
 *  otherwise. Each part is optional; the parts can overlap (`stall` and
 *  `hidden` happen during the others). */
export interface ClientOpBreakdown {
  /** Waiting on the server: from the request going out to its answer
   *  arriving on this page. Includes the network and anything ahead of the
   *  answer on the same socket (see `behind`). */
  server?: number;
  /** Work on this page or in its local database. */
  local?: number;
  /** Waiting in the local database worker's queue. */
  queue?: number;
  /** Before the request could go out: the socket connecting, `AUTH`. */
  wait?: number;
  /** The page was hidden. A background tab's timers are throttled, so
   *  timeouts and deadlines run late. */
  hidden?: number;
  /** The page's main thread was busy with something else (long tasks, or
   *  timer lag where the browser reports no long tasks, as Firefox). */
  stall?: number;
  /** Kilobytes that arrived on the same socket while this answer was
   *  awaited: what it queued behind, a drive pull for instance. */
  behind?: number;
}

const PARTS = [
  'server',
  'local',
  'queue',
  'wait',
  'hidden',
  'stall',
  'behind',
] as const satisfies ReadonlyArray<keyof ClientOpBreakdown>;

export interface SlowClientOp extends ClientOpBreakdown {
  k: ClientOpKind;
  ms: number;
}

/** The body of `POST /telemetry/client`, version 1. */
export interface ClientTelemetryReport {
  v: 1;
  app: string;
  browser: BrowserFamily;
  ops: Array<{ k: ClientOpKind; b: number[] }>;
  slow: SlowClientOp[];
}

export type BrowserFamily = 'chrome' | 'edge' | 'firefox' | 'safari' | 'other';

/** An operation at least this slow is kept with its breakdown. */
export const SLOW_OP_MS = 1000;
/** Slowest operations one report carries. */
const MAX_SLOW = 5;

/** How often a report is sent while there is something to send. */
export const FLUSH_INTERVAL_MS = 60_000;
export const CLIENT_TELEMETRY_PATH = '/telemetry/client';
export const CAP_CLIENT_TELEMETRY = 'client-telemetry';

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

/** The bucket `ms` falls in: the first whose bound it does not exceed. */
export function bucketIndex(ms: number): number {
  for (let i = 0; i < CLIENT_BUCKETS_MS.length; i++) {
    if (ms <= CLIENT_BUCKETS_MS[i]) return i;
  }

  return CLIENT_BUCKETS_MS.length;
}

/**
 * Whether a subject is a list the server pages: `/query`, `/search`,
 * `/commits`, `/collections…`, or any URL with paging parameters. Mirrors
 * `is_list_subject` in `server/src/telemetry.rs`.
 */
export function isListSubject(subject: string): boolean {
  const afterScheme = subject.includes('://')
    ? subject.slice(subject.indexOf('://') + 3).replace(/^[^/?]*/, '')
    : subject.startsWith('internal:')
      ? subject.slice('internal:'.length)
      : subject;
  const [rawPath, query = ''] = afterScheme.split('?', 2);
  const path = rawPath.replace(/\/+$/, '');

  if (
    path === '/query' ||
    path === '/search' ||
    path === '/commits' ||
    path === '/collections' ||
    path.startsWith('/collections/')
  ) {
    return true;
  }

  return query
    .split('&')
    .some(
      pair => pair.startsWith('current_page=') || pair.startsWith('page_size='),
    );
}

export function browserFamily(userAgent: string | undefined): BrowserFamily {
  if (!userAgent) return 'other';
  if (/\bEdg(e|A|iOS)?\//.test(userAgent)) return 'edge';
  if (/\b(Firefox|FxiOS)\//.test(userAgent)) return 'firefox';
  if (/\b(Chrome|Chromium|CriOS)\//.test(userAgent)) return 'chrome';
  if (/\bSafari\//.test(userAgent)) return 'safari';

  return 'other';
}

/** Bucket counts per kind, and the slowest few, since the last drain. */
export class ClientTelemetryAggregator {
  private counts = new Map<ClientOpKind, number[]>();
  private slowest: SlowClientOp[] = [];

  public record(
    kind: ClientOpKind,
    ms: number,
    breakdown?: ClientOpBreakdown,
  ): void {
    if (!Number.isFinite(ms) || ms < 0 || !KINDS.includes(kind)) return;

    let buckets = this.counts.get(kind);

    if (!buckets) {
      buckets = new Array<number>(CLIENT_BUCKETS_MS.length + 1).fill(0);
      this.counts.set(kind, buckets);
    }

    buckets[bucketIndex(ms)] += 1;

    if (ms < SLOW_OP_MS) return;

    const last = this.slowest[this.slowest.length - 1];

    if (this.slowest.length >= MAX_SLOW && last && last.ms >= ms) return;

    const slow: SlowClientOp = { k: kind, ms: round(ms) };

    for (const part of PARTS) {
      const value = breakdown?.[part];

      if (value !== undefined && Number.isFinite(value) && value >= 0) {
        slow[part] = round(value);
      }
    }

    this.slowest.push(slow);
    this.slowest.sort((a, b) => b.ms - a.ms);
    this.slowest.length = Math.min(this.slowest.length, MAX_SLOW);
  }

  public get isEmpty(): boolean {
    return this.counts.size === 0;
  }

  /** The report since the last drain, or undefined when nothing happened.
   *  Resets the counts either way. */
  public drain(meta: {
    app: string;
    browser: BrowserFamily;
  }): ClientTelemetryReport | undefined {
    if (this.isEmpty) return undefined;

    const report: ClientTelemetryReport = {
      v: 1,
      app: meta.app,
      browser: meta.browser,
      ops: [...this.counts].map(([k, b]) => ({ k, b })),
      slow: this.slowest,
    };

    this.counts = new Map();
    this.slowest = [];

    return report;
  }
}

function round(ms: number): number {
  return Math.round(ms * 10) / 10;
}

interface TelemetryState {
  aggregator: ClientTelemetryAggregator;
  endpoint: string | undefined;
  appVersion: string;
  timer: ReturnType<typeof setInterval> | undefined;
  longTasks: PerformanceObserver | undefined;
  /** Timer-lag sampler, where the browser reports no long tasks. */
  lagTimer?: ReturnType<typeof setInterval>;
  onHidden: (() => void) | undefined;
  /** {@link pageClock}'s running totals. */
  page?: PageTotals;
}

/** How long the page was hidden, and its main thread blocked, so far. */
interface PageTotals {
  hiddenMs: number;
  hiddenSince: number | undefined;
  stallMs: number;
  listening: boolean;
}

/** On `globalThis`, so that every bundled copy of this module (the app, a
 *  pre-bundled dependency) counts into one place; see `perf-trace.ts`. */
const globalScope = globalThis as typeof globalThis & {
  __atomicClientTelemetry?: TelemetryState;
};

const state: TelemetryState = (globalScope.__atomicClientTelemetry ??= {
  aggregator: new ClientTelemetryAggregator(),
  endpoint: undefined,
  appVersion: 'unknown',
  timer: undefined,
  longTasks: undefined,
  onHidden: undefined,
});

/**
 * Count one operation. Cheap (a bucket increment), and bounded in memory
 * whether or not reporting is on, so it is safe on hot paths.
 */
export function recordClientOp(
  kind: ClientOpKind,
  ms: number,
  breakdown?: ClientOpBreakdown,
): void {
  state.aggregator.record(kind, ms, breakdown);
}

function pageTotals(): PageTotals {
  const page = (state.page ??= {
    hiddenMs: 0,
    hiddenSince: undefined,
    stallMs: 0,
    listening: false,
  });

  if (!page.listening && typeof document !== 'undefined') {
    page.listening = true;

    const update = () => {
      const now = nowMs();

      if (document.visibilityState === 'hidden') {
        page.hiddenSince ??= now;
      } else if (page.hiddenSince !== undefined) {
        page.hiddenMs += now - page.hiddenSince;
        page.hiddenSince = undefined;
      }
    };

    update();
    document.addEventListener('visibilitychange', update);
  }

  return page;
}

/** A point in the page's life to measure an operation from. */
export interface PageClock {
  at: number;
  hidden: number;
  stall: number;
}

function hiddenSoFar(page: PageTotals, now: number): number {
  return (
    page.hiddenMs +
    (page.hiddenSince === undefined ? 0 : now - page.hiddenSince)
  );
}

/** Now, with how long the page has been hidden and blocked so far. */
export function pageClock(): PageClock {
  const page = pageTotals();
  const at = nowMs();

  return { at, hidden: hiddenSoFar(page, at), stall: page.stallMs };
}

/** How long since `clock`, and how much of it the page was hidden or its
 *  main thread blocked. Those two are left out when zero. */
export function sincePageClock(clock: PageClock): {
  ms: number;
  hidden?: number;
  stall?: number;
} {
  const page = pageTotals();
  const now = nowMs();
  const hidden = hiddenSoFar(page, now) - clock.hidden;
  const stall = page.stallMs - clock.stall;

  return {
    ms: now - clock.at,
    ...(hidden > 0 ? { hidden } : {}),
    ...(stall > 0 ? { stall } : {}),
  };
}

/** Counts a blocked main thread: a long task, or timer lag. */
function recordStall(ms: number): void {
  pageTotals().stallMs += ms;
  recordClientOp('longtask', ms);
}

/** Starts timing an operation; call the result when it ends. The page's
 *  hidden and blocked time during it are added to its breakdown. */
export function startClientOp(
  kind: ClientOpKind,
): (breakdown?: ClientOpBreakdown) => void {
  const clock = pageClock();

  return breakdown => {
    const { ms, ...page } = sincePageClock(clock);

    recordClientOp(kind, ms, { ...page, ...breakdown });
  };
}

/** Wraps a `perfSpan` closer so the same end also counts as `kind`, once
 *  however often the closer is called. */
export function withClientOp<P>(
  close: (payload?: P) => void,
  kind: ClientOpKind,
): (payload?: P) => void {
  const end = startClientOp(kind);
  let counted = false;

  return payload => {
    close(payload);

    if (counted) return;
    counted = true;
    end();
  };
}

/** The app's version, sent with each report. */
export function setClientTelemetryAppVersion(version: string): void {
  state.appVersion = version;
}

/** Whether reports are being sent, and where. */
export function clientTelemetryEndpoint(): string | undefined {
  return state.endpoint;
}

/**
 * Report to `serverUrl` from now on: every {@link FLUSH_INTERVAL_MS}, and
 * when the page is hidden. Operations counted before this call are in the
 * first report. Calling it again only changes the server.
 */
export function enableClientTelemetry(serverUrl: string): void {
  let endpoint: string;

  try {
    const url = new URL(serverUrl);

    if (url.protocol !== 'https:' && url.protocol !== 'http:') return;
    endpoint = new URL(CLIENT_TELEMETRY_PATH, url.origin).toString();
  } catch {
    return;
  }

  state.endpoint = endpoint;

  if (state.timer === undefined) {
    state.timer = setInterval(() => flushClientTelemetry(), FLUSH_INTERVAL_MS);
    // Never keep a Node process (tests, the CLI) alive for this.
    (state.timer as { unref?: () => void }).unref?.();
  }

  if (!state.onHidden && typeof document !== 'undefined') {
    state.onHidden = () => {
      if (document.visibilityState === 'hidden') flushClientTelemetry();
    };

    document.addEventListener('visibilitychange', state.onHidden);
    globalThis.addEventListener?.('pagehide', state.onHidden);
  }

  if (
    !state.longTasks &&
    typeof PerformanceObserver !== 'undefined' &&
    PerformanceObserver.supportedEntryTypes?.includes('longtask')
  ) {
    try {
      state.longTasks = new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
          recordStall(entry.duration);
        }
      });
      // `buffered`: the long tasks of the page load, before the socket was up.
      state.longTasks.observe({ type: 'longtask', buffered: true });
    } catch {
      state.longTasks = undefined;
    }
  }

  if (!state.longTasks && state.lagTimer === undefined) {
    state.lagTimer = startLagSampler();
  }
}

/** How often the lag sampler expects to run. */
export const LAG_TICK_MS = 250;
/** Lag below this is ordinary timer jitter. */
const LAG_MIN_MS = 50;

/**
 * Firefox and Safari report no `longtask` entries, so a page blocked for
 * seconds there looked idle. A timer that should run every
 * {@link LAG_TICK_MS} and runs late was blocked by whatever ran meanwhile:
 * count the lateness as a long task. Not while the page is hidden, where the
 * browser itself delays timers.
 */
function startLagSampler(): ReturnType<typeof setInterval> {
  let last = nowMs();

  const timer = setInterval(() => {
    const now = nowMs();
    const lag = now - last - LAG_TICK_MS;
    last = now;
    const hidden =
      typeof document !== 'undefined' && document.visibilityState === 'hidden';

    if (!hidden && lag >= LAG_MIN_MS) recordStall(lag);
  }, LAG_TICK_MS);
  (timer as { unref?: () => void }).unref?.();

  return timer;
}

/** Stop reporting (the server stopped asking, or a test is done). What was
 *  counted is kept for a later {@link enableClientTelemetry}. */
export function disableClientTelemetry(): void {
  state.endpoint = undefined;

  if (state.timer !== undefined) clearInterval(state.timer);
  state.timer = undefined;
  state.longTasks?.disconnect();
  state.longTasks = undefined;
  if (state.lagTimer !== undefined) clearInterval(state.lagTimer);
  state.lagTimer = undefined;

  if (state.onHidden && typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', state.onHidden);
    globalThis.removeEventListener?.('pagehide', state.onHidden);
  }

  state.onHidden = undefined;
}

/**
 * Send what was counted since the last report, if reporting is on and there
 * is anything. Returns the report that was handed to the browser.
 *
 * `sendBeacon` with a `text/plain` body: it survives the page closing, needs
 * no CORS preflight, and nothing waits for the answer.
 */
export function flushClientTelemetry(): ClientTelemetryReport | undefined {
  const endpoint = state.endpoint;

  if (!endpoint) return undefined;

  const report = state.aggregator.drain({
    app: state.appVersion,
    browser: browserFamily(globalThis.navigator?.userAgent),
  });

  if (!report) return undefined;

  const body = JSON.stringify(report);

  try {
    if (typeof navigator !== 'undefined' && navigator.sendBeacon) {
      navigator.sendBeacon(
        endpoint,
        new Blob([body], { type: 'text/plain;charset=UTF-8' }),
      );
    } else if (typeof fetch !== 'undefined') {
      void fetch(endpoint, {
        method: 'POST',
        body,
        keepalive: true,
        credentials: 'omit',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      }).catch(() => undefined);
    }
  } catch {
    // Telemetry never breaks the app.
  }

  return report;
}
