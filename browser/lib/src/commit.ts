import stringify from 'fast-json-stable-stringify';
// https://github.com/paulmillr/noble-ed25519/issues/38

import { Client } from './client.js';
import { type JSONValue, type JSONArray } from './value.js';
import { decodeB64, encodeB64 } from './base64.js';
import { commits } from './ontologies/commits.js';
import { core } from './ontologies/core.js';
import type { Agent } from './agent.js';
import { identifierKind } from './subject.js';
import { perfSpan } from './perf-trace.js';

/** A {@link Commit} without its signature, signer and timestamp */
export interface CommitBuilderI {
  /** The resource being edited */
  subject: string;
  /** The property-value combinations being edited https://atomicdata.dev/properties/set */
  set?: Record<string, JSONValue>;
  /**
   * The property-value combinations for which one or more ResourceArrays will
   * be appended. https://atomicdata.dev/properties/push
   */
  push?: Record<string, JSONArray>;
  /** Loro CRDT binary update for the entire resource */
  loroUpdate?: Uint8Array;
  /** The properties that need to be removed. https://atomicdata.dev/properties/remove */
  remove?: string[];
  /** If true, the resource must be deleted. https://atomicdata.dev/properties/destroy */
  destroy?: boolean;
  /**
   * URL of an earlier envelope, optional audit metadata. Not a causal gate.
   */
  previousCommit?: string;
  /** Whether this is the first commit for a Resource. */
  isGenesis?: boolean;
}

interface CommitBuilderBase {
  loroUpdate?: Uint8Array;
  destroy?: boolean;
  isGenesis?: boolean;
}

type JSONADObject = Record<string, JSONValue>;

/** Return the current time as Atomic Data timestamp. Milliseconds since unix epoch. */
/** Resolve the commitId (the `did:ad:commit:<sig>` URL or
 *  whatever the server stored) for a freshly-acked Commit. */
export function commitIdOf(commit: Commit): string | undefined {
  return (
    (commit.id as string | undefined) ??
    (commit.signature ? `atomic:commit:${commit.signature}` : undefined)
  );
}

/**
 * True for subjects that identify a Commit rather than an editable resource.
 *
 * Two shapes exist: the `did:ad:commit:<sig>` URI this client mints, and the
 * `<server>/commits/<sig>` URL older servers used — still carried by every
 * resource imported from one. Commits are immutable, so a Commit subject must
 * never reach the outbox: the server rejects the write on every attempt and
 * the entry retries forever.
 *
 * The URL form is matched on the reserved `/commits/` route specifically, not
 * anywhere in the string, so a user's own resource that happens to live under
 * a folder named "commits" is not mistaken for one.
 */
export function isCommitSubject(subject: string): boolean {
  if (identifierKind(subject) === 'commit') return true;

  if (!subject.startsWith('http://') && !subject.startsWith('https://')) {
    return false;
  }

  try {
    return new URL(subject).pathname.startsWith('/commits/');
  } catch {
    return false;
  }
}

/**
 * How far the server's clock is ahead of this device's, in ms, for commits.
 * Learned only from a "must lie in the past" refusal (see
 * {@link learnServerClock}); zero until then. A clock that runs behind never
 * moves it: commits keep the device's own time.
 */
let serverClockOffsetMs = 0;

/**
 * The same, per server origin, for authentication proofs (AUTH frames and
 * signed request headers) only. A clock that runs behind is refused with
 * "Timestamp is too old"; that teaches the offset of that one server, so the
 * proof it gets is fresh in its time, and nothing else is dated by it.
 */
const authClockOffsetMs = new Map<string, number>();

/** A device clock this far off is broken, not skewed; don't follow it. */
const MAX_CLOCK_OFFSET_MS = 24 * 60 * 60 * 1000;

/**
 * The server's two clock refusals, `check_timestamp_in_past` and
 * `check_timestamp_fresh` in `lib/src/utils.rs`. Both carry the server's
 * time. `clock_refusal_vectors.json` holds the sentences, and a Rust and a
 * TS test check them against these.
 */
const FUTURE_TIMESTAMP_REFUSAL = /Timestamp now: (\d+) CreatedAt is: \d+/;
const STALE_TIMESTAMP_REFUSAL =
  /Timestamp is too old \(\d+ ms; max \d+ ms\)\. Sign a fresh one\. Timestamp now: (\d+) signed at: \d+/;

/** The origin a subject or URL is served from, or undefined for a DID. */
function originOf(subjectOrOrigin: string | undefined): string | undefined {
  if (!subjectOrOrigin) return undefined;

  try {
    const origin = new URL(subjectOrOrigin).origin;

    return origin === 'null' ? undefined : origin;
  } catch {
    return undefined;
  }
}

/**
 * Timestamp for signing, in the server's time.
 *
 * Without `origin` (commits), the offset learned from a clock that runs
 * ahead. With the origin of the server an authentication proof is for, that
 * server's own offset when one was learned.
 */
export function getTimestampNow(origin?: string): number {
  const key = originOf(origin);
  const offset =
    key !== undefined && authClockOffsetMs.has(key)
      ? authClockOffsetMs.get(key)!
      : serverClockOffsetMs;

  return Math.round(Date.now() + offset);
}

/**
 * Adopts the server's clock from a refusal of the device's timestamp.
 *
 * The server accepts a timestamp at most 10 s ahead of its own clock, and an
 * authentication proof at most 5 minutes old. A device whose clock is off by
 * more had every authentication refused, and nothing it did could ever sync.
 * Both refusals carry the server's time:
 *
 * - "must lie in the past" (clock ahead): later commits and proofs use the
 *   server's time.
 * - "Timestamp is too old" (clock behind): later proofs for `origin` use that
 *   server's time. Without an origin nothing is learned, so a commit is
 *   never dated ahead of the device by it.
 *
 * Returns whether the message was such a refusal and the offset was adopted.
 */
export function learnServerClock(message: string, origin?: string): boolean {
  const future = FUTURE_TIMESTAMP_REFUSAL.exec(message);
  const stale = future ? null : STALE_TIMESTAMP_REFUSAL.exec(message);
  const match = future ?? stale;

  if (!match) return false;

  const offset = Number(match[1]) - Date.now();

  if (!Number.isFinite(offset) || Math.abs(offset) > MAX_CLOCK_OFFSET_MS) {
    return false;
  }

  const key = originOf(origin);

  if (future) {
    serverClockOffsetMs = offset;
  } else if (key === undefined) {
    return false;
  }

  if (key !== undefined) authClockOffsetMs.set(key, offset);

  return true;
}

/** Whether an error is the server refusing a timestamp from the future. */
export function isFutureTimestampRefusal(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);

  return FUTURE_TIMESTAMP_REFUSAL.test(message);
}

/**
 * Whether an error is the server refusing the device's clock, ahead or
 * behind. One fresh attempt, after {@link learnServerClock}, can pass.
 */
export function isClockRefusal(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);

  return (
    FUTURE_TIMESTAMP_REFUSAL.test(message) ||
    STALE_TIMESTAMP_REFUSAL.test(message)
  );
}

/** Forget learned offsets. For tests. */
export function resetServerClock(): void {
  serverClockOffsetMs = 0;
  authClockOffsetMs.clear();
}

/** A {@link Commit} without its signature, signer and timestamp */
export class CommitBuilder {
  // WARNING
  // If you add stuff here, add it to `.clone()!` too!
  private _subject: string;
  private _loroUpdate?: Uint8Array;
  private _destroy?: boolean;
  private _isGenesis?: boolean;

  /** Removes any query parameters from the Subject */
  public constructor(subject: string, base: CommitBuilderBase = {}) {
    this._subject = Client.removeQueryParamsFromURL(subject);
    this._loroUpdate = base.loroUpdate;
    this._destroy = base.destroy;
    this._isGenesis = base.isGenesis;
  }

  public get subject(): string {
    return this._subject;
  }

  public get loroUpdate() {
    return this._loroUpdate;
  }

  public get destroy() {
    return this._destroy;
  }

  public get isGenesis() {
    return this._isGenesis;
  }

  /** Set a Loro CRDT binary update for this commit. */
  public setLoroUpdate(update: Uint8Array): CommitBuilder {
    this._loroUpdate = update;

    return this;
  }

  public setDestroy(destroy: boolean): CommitBuilder {
    this._destroy = destroy;

    return this;
  }

  public setIsGenesis(isGenesis: boolean): CommitBuilder {
    this._isGenesis = isGenesis;

    return this;
  }

  public setSubject(subject: string): CommitBuilder {
    this._subject = subject;

    return this;
  }

  /**
   * Signs the commit using the privateKey of the Agent, and returns a full
   * Commit which is ready to be sent to an Atomic-Server `/commit` endpoint.
   */
  public sign(agent: Agent): Promise<Commit> {
    return this.signAt(agent, getTimestampNow());
  }

  /** Returns true if the CommitBuilder has non-empty changes (loroUpdate, destroy) */
  public hasUnsavedChanges(): boolean {
    return !!this.destroy || this.loroUpdate !== undefined;
  }

  /**
   * Creates a clone of the CommitBuilder. This is required, because I want to
   * prevent any adjustments to the CommitBuilder while signing, as this could
   * cause race conditions with wrong signatures
   */
  // Warning: I'm not sure whether this actually solves the issue. Might be a good idea to remove this.
  public clone(): CommitBuilder {
    const base = {
      loroUpdate: this.loroUpdate,
      destroy: this.destroy,
      isGenesis: this.isGenesis,
    };

    return new CommitBuilder(this.subject, structuredClone(base));
  }

  public toPlainObject(): CommitBuilderI {
    return {
      subject: this.subject,
      destroy: this.destroy,
      isGenesis: this.isGenesis,
      loroUpdate: this.loroUpdate,
    };
  }

  /** Creates a signature for a Commit using the private Key of some Agent. */
  public async signAt(
    /** The agent signing the commit */
    agent: Agent,
    /** Time of signing in millisecons since unix epoch */
    createdAt: number,
  ): Promise<Commit> {
    if (agent.subject === undefined) {
      throw new Error('Cannot sign commit if the agent has no subject');
    }

    if (!this.hasUnsavedChanges()) {
      throw new Error(`No changes to commit in ${this.subject}`);
    }

    const commitPreSigned: UnsignedCommit = {
      ...this.clone().toPlainObject(),
      createdAt,
      signer: agent.subject,
    };

    // Genesis must be set explicitly via CommitBuilder.setIsGenesis(true).
    // We never infer genesis from the subject pattern — that was the source of
    // accidental genesis commits when a stale `_new:` subject ended up on an
    // edit commit.
    const isExplicitGenesis = this._isGenesis === true;

    if (isExplicitGenesis) {
      commitPreSigned.isGenesis = true;
    }

    const closeSign = perfSpan('commit.signAt');
    const serializedCommit = serializeDeterministically({ ...commitPreSigned });
    const signature = await agent.sign(serializedCommit);
    closeSign();

    let subject = commitPreSigned.subject;

    // DID-genesis substitution: only needed for placeholder subjects where
    // the real DID isn't known until after signing. Two accepted forms:
    //   - `_new:…`         — the client's random placeholder (store.newResource)
    //   - `did:ad:genesis` — the server's and legacy-client convention
    // Any OTHER `did:ad:…` subject (agent, or a pre-derived drive/resource
    // DID) already has its canonical identity — substituting it would rename
    // the resource mid-flight and break downstream references (signer,
    // privateDrive, invite target, …).
    const subjectIsPlaceholder =
      commitPreSigned.subject.startsWith('_new:') ||
      commitPreSigned.subject === 'did:ad:genesis';

    if (isExplicitGenesis && subjectIsPlaceholder) {
      subject = `atomic:${signature}`;
    }

    const commitPostSigned: Commit = {
      ...commitPreSigned,
      subject,
      signature,
    };

    return commitPostSigned;
  }
}

/** A {@link Commit} without its signature, but with a signer and timestamp */
interface UnsignedCommit extends CommitBuilderI {
  /** https://atomicdata.dev/properties/signer */
  signer: string;
  /** Unix timestamp in milliseconds, see https://atomicdata.dev/properties/createdAt */
  createdAt: number;
}

/**
 * A Commit represents a (set of) changes to one specific Resource. See
 * https://atomicdata.dev/classes/Commit If you want to create a Commit, you
 * should probably use the {@link CommitBuilder} and call `.sign()` on it.
 */
export interface Commit extends UnsignedCommit {
  /** https://atomicdata.dev/properties/signature */
  signature: string;
  /**
   * Subject of created Commit. Will only be present after it was accepted and
   * applied by the Server.
   */
  id?: string;
}

const serializeMap = {
  subject: commits.properties.subject,
  set: commits.properties.set,
  push: commits.properties.push,
  remove: commits.properties.remove,
  destroy: commits.properties.destroy,
  previousCommit: commits.properties.previousCommit,
  isGenesis: commits.properties.isGenesis,
  createdAt: commits.properties.createdAt,
  signer: commits.properties.signer,
  signature: commits.properties.signature,
  loroUpdate: commits.properties.loroUpdate,
  id: 'id',
};

/** Replaces the keys of a Commit object with their respective json-ad key */
export function commitToJsonADObject(
  commit: UnsignedCommit | Commit,
  origin?: string,
): JSONADObject {
  const jsonAdObj: JSONADObject = {
    [core.properties.isA]: [commits.classes.commit],
  };

  for (const kv of Object.entries(commit)) {
    const [key, value] = kv as [keyof Commit, Commit[keyof Commit]];
    const serializedKey = serializeMap[key];

    if (serializedKey) {
      jsonAdObj[serializedKey] = serializeCommitValue(key, value);
    }
  }

  if (origin && commit.subject) {
    jsonAdObj['@id'] = commit.subject;
  }

  return jsonAdObj;
}

function serializeCommitValue<K extends keyof Commit>(
  key: K,
  value: Commit[K],
): JSONValue {
  // loroUpdate is a binary blob, serialized as a plain base64 string
  if (key === 'loroUpdate') {
    const castValue = value as Commit['loroUpdate'];

    if (castValue !== undefined) {
      return encodeB64(castValue);
    }

    return undefined;
  }

  // The rest of the values can just be returned as is
  return value as JSONValue;
}

/**
 * Takes a commit and serializes it deterministically (canonicilaization). Is
 * used both for signing Commits as well as serializing them.
 * https://docs.atomicdata.dev/core/json-ad.html#canonicalized-json-ad
 *
 * For DID genesis commits the `subject` field is excluded from the signed
 * bytes because the subject is derived from the signature itself (circular
 * dependency). `isGenesis` is kept in the bytes so both sides sign/verify the
 * same content.
 */
export function serializeDeterministically(
  commit: UnsignedCommit | Commit,
  /**
   * Keep the genesis `subject` in the output. Off for SIGNING (the subject is
   * derived from the signature, so it can't be in the signed bytes). On for the
   * NETWORK body: a cert-minted DID (`did:ad:<cert-signature>`) is NOT the
   * commit signature, so the server can't re-derive it — it must be told. The
   * server still verifies the content signature over the subject-less bytes, so
   * including it here is safe (and, for a legacy DID, it equals the signature
   * the server would derive anyway).
   */
  includeGenesisSubject = false,
): string {
  // Remove empty arrays, objects, false values from root
  if (commit.remove && Object.keys(commit.remove).length === 0) {
    delete commit.remove;
  }

  if (commit.set && Object.keys(commit.set).length === 0) {
    delete commit.set;
  }

  if (commit.push && Object.keys(commit.push).length === 0) {
    delete commit.push;
  }

  if (commit.destroy === false) {
    delete commit.destroy;
  }

  if (commit.loroUpdate === undefined) {
    delete commit.loroUpdate;
  }

  const jsonadCommit = commitToJsonADObject(commit);

  // For DID genesis commits the subject is excluded from the SIGNED bytes — it
  // is derived from the signature so it cannot be part of them (circular dep).
  // The network body keeps it (see `includeGenesisSubject`) so the server can
  // use the real cert DID instead of re-deriving `did:ad:<commit-signature>`.
  // isGenesis always stays so the server can read and verify it.
  if (commit.isGenesis === true && !includeGenesisSubject) {
    delete jsonadCommit[commits.properties.subject];
  }

  // Canonical serialization should never include @id for commits
  delete jsonadCommit['@id'];

  return stringify(jsonadCommit);
}

export function parseCommitJSON(str: string): Commit {
  try {
    const jsonAdObj = JSON.parse(str);

    // Check if it's an object
    if (typeof jsonAdObj !== 'object') {
      throw new Error(`Commit is not an object`);
    }

    const subject = jsonAdObj[commits.properties.subject];
    const set = jsonAdObj[commits.properties.set];
    const push = jsonAdObj[commits.properties.push];
    const loroUpdate = parseLoroUpdateValue(
      jsonAdObj[commits.properties.loroUpdate],
    );
    const signer = jsonAdObj[commits.properties.signer];
    const createdAt = jsonAdObj[commits.properties.createdAt];
    const remove: string[] | undefined = jsonAdObj[commits.properties.remove];
    const destroy: boolean | undefined = jsonAdObj[commits.properties.destroy];
    const signature: string = jsonAdObj[commits.properties.signature];
    const id: undefined | string = jsonAdObj['@id'];
    const previousCommit: undefined | string =
      jsonAdObj[commits.properties.previousCommit];
    const isGenesis: undefined | boolean =
      jsonAdObj[commits.properties.isGenesis];

    if (!signature) {
      throw new Error(`Commit has no signature`);
    }

    return {
      subject,
      set,
      push,
      loroUpdate,
      signer,
      createdAt,
      remove,
      destroy,
      signature,
      id,
      previousCommit,
      isGenesis,
    };
  } catch (e) {
    throw new Error(`Could not parse commit: ${e}, Commit: ${str}`);
  }
}

function parseLoroUpdateValue(value: JSONValue): Uint8Array | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (typeof value === 'string') {
    return decodeB64(value);
  }

  throw new Error(
    `Invalid loroUpdate value, expected base64 string: ${JSON.stringify(value)}`,
  );
}
