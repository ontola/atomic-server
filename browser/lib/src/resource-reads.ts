import type { StoreDatabase } from './client-db.native.js';
import { isNotFound, isUnauthorized, RequestCancelledError } from './error.js';
import type { Resource } from './resource.js';
import type { WSClient } from './websockets.js';

/** A large response can exceed a socket frame or time out on the worker hop. */
const READ_CHUNK = 200;

/** Each caller gets its own entry from a shared worker read or GET_MANY. */
function batchReads<T>(
  read: (subjects: string[]) => Promise<T[]>,
  ready?: () => Promise<unknown> | undefined,
) {
  let batch: { subjects: string[]; results: Promise<T[]> } | undefined;

  return (subject: string) => {
    if (!batch) {
      const subjects: string[] = [];
      const results = Promise.resolve().then(async () => {
        // Keep collecting through the render pass and worker initialization.
        // Once sent, new reads must go into the next batch.
        try {
          if (ready) await ready();
        } finally {
          if (batch?.subjects === subjects) batch = undefined;
        }

        return read(subjects);
      });
      batch = { subjects, results };
    }

    const { subjects, results } = batch;
    const index = subjects.push(subject) - 1;
    if (subjects.length === READ_CHUNK) batch = undefined;

    return results.then(rows => rows[index]);
  };
}

/** Share pending and in-flight reads. A later refresh must get a fresh read. */
function shareRead<T>(
  reads: Map<string, Promise<T>>,
  subject: string,
  read: () => Promise<T>,
): Promise<T> {
  const running = reads.get(subject);
  if (running) return running;

  const tracked = read().finally(() => {
    if (reads.get(subject) === tracked) reads.delete(subject);
  });
  reads.set(subject, tracked);

  return tracked;
}

// A missing row (false) differs from no database to ask (undefined).
type LocalResult = boolean | undefined;
type ReadLocal = (subject: string) => Promise<LocalResult>;

interface ReadTarget {
  normalize(subject: string): string;
  hydrate(
    subject: string,
    value: Record<string, unknown>,
    snapshot: Uint8Array | null,
  ): boolean;
  failEntry(subject: string, error: Error): Resource;
}

/** Single reads and lists share pending GETs. A worker batch belongs to
 * one database attachment, a GET_MANY batch to one socket in a list. */
export class ResourceReads {
  private readonly requests = new Map<string, Promise<Resource>>();
  private readonly stalled = new WeakSet<Promise<Resource>>();
  local = this.newReader();

  constructor(private readonly target: ReadTarget) {}

  attach(db?: StoreDatabase): void {
    this.local = this.newReader(db);
  }

  /** Render placeholders must settle across account changes. Lists and
   * explicit local reads stay bound to the database they asked. */
  async forRender(subject: string): Promise<LocalResult> {
    for (;;) {
      const read = this.local;

      try {
        const hit = await read(subject);
        if (read === this.local) return hit;
      } catch (error) {
        if (read === this.local) throw error;
      }
    }
  }

  private newReader(db?: StoreDatabase): ReadLocal {
    const pending = new Map<string, Promise<LocalResult>>();

    const check = () => {
      // The same worker can be detached and reattached.
      if (db && read !== this.local) {
        throw new RequestCancelledError('Local database changed during read');
      }
    };

    const batch = batchReads(
      subjects => this.readRows(subjects, db, check),
      () => db?.waitForInit(),
    );
    const read: ReadLocal = subject =>
      shareRead(pending, subject, () => batch(subject));

    return read;
  }

  private async readRows(
    subjects: string[],
    db: StoreDatabase | undefined,
    check: () => void,
  ): Promise<LocalResult[]> {
    check();
    if (!db?.isInitialized) return subjects.map(() => undefined);

    let rows;

    try {
      // Older database adapters only have the single read.
      rows = db.getResourcesWithSnapshots
        ? await db.getResourcesWithSnapshots(subjects)
        : await Promise.all(subjects.map(s => db.getResourceWithSnapshot(s)));
    } catch (e) {
      check();
      console.warn('[ClientDb] OPFS lookup failed:', e);

      return subjects.map(() => false);
    }

    return subjects.map((subject, index) => {
      // Hydrating the previous row can itself notify a subscriber.
      check();
      const { jsonAd, snapshot } = rows[index] ?? {};
      if (!jsonAd) return false;

      try {
        return this.target.hydrate(
          subject,
          JSON.parse(jsonAd),
          snapshot ?? null,
        );
      } catch (e) {
        console.warn(`[ClientDb] OPFS lookup failed for "${subject}":`, e);

        return false;
      }
    });
  }

  /** The next node's GETs must not join promises from the retired socket. */
  detachServer(): void {
    this.requests.clear();
  }

  pending(key: string): boolean {
    return this.requests.has(key);
  }

  /** Nobody waits for this read any more. It still counts when it finishes. */
  markStalled(key: string): void {
    const running = this.requests.get(key);
    if (running) this.stalled.add(running);
  }

  /** Whether a read is running that has been waited for too long. */
  isStalled(key: string): boolean {
    const running = this.requests.get(key);

    return !!running && this.stalled.has(running);
  }

  fetch(
    key: string,
    load: () => Promise<Resource>,
    refresh = false,
  ): Promise<Resource> {
    if (refresh) this.requests.delete(key);

    return shareRead(this.requests, key, load);
  }

  list() {
    const sockets = new Map<
      WSClient,
      (subject: string) => Promise<Resource | Error>
    >();

    const fetch = async (ws: WSClient, subject: string) => {
      let batch = sockets.get(ws);

      if (!batch) {
        batch = batchReads(chunk => ws.fetchMany(chunk));
        sockets.set(ws, batch);
      }

      const entry = await batch(subject);

      return entry instanceof Error
        ? this.target.failEntry(subject, entry)
        : entry;
    };

    // A single GET can start before or during local hydration. Only a
    // missing or forbidden response should fail an individual entry.
    const join = (subject: string, work: Promise<Resource>) =>
      work.catch(error => {
        if (!isNotFound(error) && !isUnauthorized(error)) throw error;

        return this.target.failEntry(subject, error);
      });

    return {
      pending: (subject: string) => {
        const work = this.requests.get(this.target.normalize(subject));

        return work && join(subject, work);
      },
      fetch: (ws: WSClient, subject: string) => {
        const key = this.target.normalize(subject);
        const work = this.fetch(key, () => fetch(ws, subject));

        return join(subject, work);
      },
    };
  }
}
