import { blake3 } from '@noble/hashes/blake3.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import type { LoroDoc } from 'loro-crdt';
import { Datatype, datatypeTag } from './datatypes.js';
import { jcs } from './jcs.js';
import { LoroLoader } from './loro-loader.js';
import { core } from './ontologies/core.js';
import {
  canonicalizeScheme,
  identifierKind,
  isAgentSubject,
  isAtomicIdentifier,
  isSlotSubject,
  slotSubject,
} from './subject.js';
import type { JSONValue } from './value.js';

/**
 * Slot identifiers: `atomic:slot:{blake3-hex}`.
 *
 * A slot is a resource the app makes without being asked (Trash, Comments, the
 * task table). Its ID is a hash of where it was first made (`origin`) and what
 * it is for (`key`), so two devices that each make it offline make the same
 * resource. Its start content is a *seed*: the same Loro operations on every
 * device, so the two copies merge without losing anything.
 *
 * See `planning/slot-ids.md`. The Rust twin is `lib/src/slot.rs`; both read
 * `lib/tests/fixtures/slots.json`. The hash, the seed and the order of its
 * operations are permanent: a change makes devices disagree.
 */

/** Domain separation for slot IDs. Keeps them apart from other hashes. */
export const SLOT_IDENTITY_CONTEXT = 'atomic slot identity v1';

/** Domain separation for the peer ID a seed is written under. */
const SLOT_SEED_CONTEXT = 'atomic slot seed v1';

export const SLOT_ORIGIN = 'https://atomicdata.dev/properties/slotOrigin';
export const SLOT_KEY = 'https://atomicdata.dev/properties/slotKey';
const DRIVE = 'https://atomicdata.dev/properties/drive';

const { parent: PARENT, name: NAME, isA: IS_A } = core.properties;

/**
 * The properties a seed starts with, in this order; the others follow sorted.
 * Fixed first places keep a longer seed of a later release from giving `name`
 * or `parent` a higher Lamport time than a rename or move of today's slot.
 */
const LEADING = [SLOT_ORIGIN, SLOT_KEY, PARENT, NAME];

/**
 * What a seed may never set: rights, who made the resource, where it is, and
 * what is derived.
 */
const NOT_IN_SEED: readonly string[] = [
  'read',
  'write',
  'append',
  'retention',
  'drive',
  'genesis',
  'createdAt',
  'createdBy',
  'lastCommit',
  'loroUpdate',
  'subject',
  'signer',
  'signature',
  'publicKey',
].map(name => `https://atomicdata.dev/properties/${name}`);

const SLOT_KEY_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)*$/;
const HASH_RE = /^[0-9a-f]{64}$/;
/** With the `u` flag a full pair is one character, so this is half of one. */
const LONE_SURROGATE = /[\uD800-\uDFFF]/u;

function hash(context: string, value: unknown): Uint8Array {
  return blake3(utf8ToBytes(jcs(value)), { context: utf8ToBytes(context) });
}

/** True for a slot key: words of `[a-z0-9]` joined by `-`, segments by `/`. */
export function isSlotKey(key: string): boolean {
  return SLOT_KEY_RE.test(key);
}

/** True for a well-formed `atomic:slot:` / `did:ad:slot:` identifier. */
export function isSlotId(subject: string): boolean {
  return (
    isSlotSubject(subject) &&
    HASH_RE.test(canonicalizeScheme(subject).slice('atomic:slot:'.length))
  );
}

/**
 * Can a slot be made in this resource? Only in one with an Atomic ID, or in
 * another slot: other addresses are not the same everywhere.
 */
export const isSlotOrigin = (subject: string): boolean =>
  !/[?#]/.test(subject) &&
  (identifierKind(subject) === 'resource' || isSlotId(subject));

/** The canonical spelling of a slot's origin. */
function canonicalOrigin(origin: string): string {
  if (!isSlotOrigin(origin))
    throw new Error(`Not a valid slot origin: '${origin}'`);

  return canonicalizeScheme(origin);
}

/** The `atomic:slot:{hex}` ID for the given origin and key. */
export function slotId(origin: string, key: string): string {
  const canonical = canonicalOrigin(origin);

  if (!isSlotKey(key)) throw new Error(`Not a valid slot key: '${key}'`);

  return slotSubject(
    bytesToHex(hash(SLOT_IDENTITY_CONTEXT, { key, origin: canonical })),
  );
}

/** Is `subject` (either prefix) the ID of this origin and key? */
export function verifySlotId(
  subject: string,
  origin: string,
  key: string,
): boolean {
  if (!isSlotId(subject)) return false;

  try {
    return canonicalizeScheme(subject) === slotId(origin, key);
  } catch {
    return false;
  }
}

export interface SlotSeedInput {
  /** The resource it is first made in, usually the drive. Never changes. */
  origin: string;
  /** What it is for, like `trash`. Never changes. */
  key: string;
  /** The English default. A translation is an ordinary edit after the seed. */
  name: string;
  isA: string[];
  /**
   * More start values: strings, slugs, markdown, URIs, dates, booleans,
   * references, lists of references (also empty ones) and JSON objects. Not
   * numbers: Rust and JavaScript do not write those alike. Anything that
   * differs per device or person is an ordinary edit after the seed.
   */
  extra?: Record<string, { datatype: Datatype; value: JSONValue }>;
}

/**
 * The start content of a slot, exactly as it goes into the Loro document:
 * `properties` holds the values, `datatypes` the tags beside them.
 */
export interface SlotSeed {
  /** The ID of the slot this seed starts. */
  readonly id: string;
  readonly origin: string;
  readonly key: string;
  readonly properties: Readonly<Record<string, string | boolean | string[]>>;
  readonly datatypes: Readonly<Record<string, string>>;
}

export function createSlotSeed(input: SlotSeedInput): SlotSeed {
  const origin = canonicalOrigin(input.origin);
  const id = slotId(origin, input.key);
  const properties: Record<string, string | boolean | string[]> = {};
  const datatypes: Record<string, string> = {};

  const add = (rawProp: string, datatype: Datatype, value: JSONValue) => {
    const prop = canonicalizeScheme(rawProp);

    if (!/^[\x21-\x7e]+$/.test(prop)) {
      throw new Error(`A slot seed cannot set the property '${rawProp}'`);
    }

    if (Object.hasOwn(properties, prop)) {
      throw new Error(`A slot seed sets ${prop} twice`);
    }

    const stored = seedValue(prop, datatype, value);
    const tag = datatypeTag(datatype, stored);
    properties[prop] = stored;
    if (tag !== undefined) datatypes[prop] = tag;
  };

  if (!input.name) throw new Error('A slot seed needs a name');
  if (input.isA.length === 0) throw new Error('A slot seed needs a class');

  add(SLOT_ORIGIN, Datatype.ATOMIC_URL, origin);
  add(SLOT_KEY, Datatype.STRING, input.key);
  add(PARENT, Datatype.ATOMIC_URL, origin);
  add(NAME, Datatype.STRING, input.name);
  add(IS_A, Datatype.RESOURCEARRAY, input.isA);

  // An old document reads a name with a tag as something else than a name.
  if (datatypes[NAME]) throw new Error('A slot name cannot look like a link');

  for (const [prop, { datatype, value }] of Object.entries(input.extra ?? {})) {
    if (NOT_IN_SEED.includes(prop)) {
      throw new Error(`A slot seed may not set ${prop}`);
    }

    add(prop, datatype, value);
  }

  return { id, origin, key: input.key, properties, datatypes };
}

function seedValue(
  prop: string,
  datatype: Datatype,
  value: JSONValue,
): string | boolean | string[] {
  const reject = (): never => {
    throw new Error(
      `A slot seed cannot hold this value for ${prop} (${datatype}); set it as an ordinary edit`,
    );
  };

  const text = (v: JSONValue): string =>
    typeof v === 'string' && !LONE_SURROGATE.test(v) ? v : reject();

  // Half a character is escaped in JSON, and Rust does not read that.
  const wellFormed = (json: string): string =>
    /\\ud[89a-f]/.test(json) ? reject() : json;

  // Written the way Rust writes it: it normalizes the URLs it reads.
  const reference = (v: JSONValue): string => {
    const subject = canonicalizeScheme(text(v));
    if (isAtomicIdentifier(subject)) return subject;
    if (!URL.canParse(subject) || new URL(subject).href !== subject) reject();

    return subject;
  };

  switch (datatype) {
    case Datatype.STRING:
    case Datatype.MARKDOWN:
    case Datatype.SLUG:
    case Datatype.URI:
    case Datatype.DATE:
      return text(value);
    case Datatype.BOOLEAN:
      return typeof value === 'boolean' ? value : reject();
    case Datatype.ATOMIC_URL:
      return reference(value);
    case Datatype.RESOURCEARRAY:
      return Array.isArray(value) ? value.map(reference) : reject();
    case Datatype.JSON:
      return typeof value === 'object' &&
        value !== null &&
        !Array.isArray(value)
        ? wellFormed(jcs(value))
        : reject();
    default:
      return reject();
  }
}

/** What the peer ID is a hash of: everything the operations hold, tags too. */
export function slotSeedCanonical(seed: SlotSeed): string {
  return jcs({ datatypes: seed.datatypes, properties: seed.properties });
}

/**
 * The Loro peer the seed is written under. Other content gives another peer:
 * reusing one with other operations would make an import fail.
 */
export function slotSeedPeer(seed: SlotSeed): `${number}` {
  const { datatypes, properties } = seed;
  const bytes = hash(SLOT_SEED_CONTEXT, { datatypes, properties });
  const peer = new DataView(bytes.buffer, bytes.byteOffset).getBigUint64(0);
  // Loro reserves the highest number.
  const highest = 0xffff_ffff_ffff_fffen;

  return `${peer > highest ? highest : peer}` as `${number}`;
}

/** A document that holds only the seed. Later edits on it get a fresh peer. */
export function buildSlotSeed(seed: SlotSeed): LoroDoc {
  const { LoroDoc: LoroDocClass, LoroList } = LoroLoader.Loro;
  const doc = new LoroDocClass();
  const fresh = doc.peerIdStr;
  doc.setPeerId(slotSeedPeer(seed));

  const properties = doc.getMap('properties');
  const datatypes = doc.getMap('datatypes');
  const rest = Object.keys(seed.properties)
    .filter(prop => !LEADING.includes(prop))
    .sort();

  for (const prop of [...LEADING, ...rest]) {
    const value = seed.properties[prop];
    const tag = seed.datatypes[prop];
    if (tag !== undefined) datatypes.set(prop, tag);

    if (Array.isArray(value)) {
      const list = properties.setContainer(prop, new LoroList());
      for (const item of value) list.push(item);
    } else {
      properties.set(prop, value);
    }
  }

  // The same moment on every device, so it says nothing about when it was made.
  doc.commit({ timestamp: 0 });
  doc.setPeerId(fresh);

  return doc;
}

/**
 * The seed, followed by the *mark* of the agent that makes the slot: its
 * `drive`, as an ordinary edit that carries the time and the agent. The seed
 * itself says neither, because it is the same on every device.
 */
export function buildMarkedSlot(
  seed: SlotSeed,
  drive: string,
  agent: string,
  madeAt: number,
): LoroDoc {
  const doc = buildSlotSeed(seed);
  doc.getMap('datatypes').set(DRIVE, 'atomicUrl');
  doc.getMap('properties').set(DRIVE, canonicalizeScheme(drive));
  doc.commit({ timestamp: madeAt, message: canonicalizeScheme(agent) });

  return doc;
}

/** An agent that made the slot, and when: the change right after the seed. */
export interface SlotMark {
  /** Unix milliseconds. */
  madeAt: number;
  agent: string;
}

/**
 * The marks in a slot's document, oldest first. Every device that made the
 * slot by itself left one. Empty when the document is not one of a slot.
 *
 * This is what `createdAt` and `createdBy` are read from. The oldest mark is
 * the same on every replica that holds the same operations, whichever genesis
 * arrived first; the earliest change is the seed, which says neither.
 */
export function slotMarks(doc: LoroDoc): SlotMark[] {
  const ends = doc.oplogVersion().toJSON();
  const marks: Array<SlotMark & { peer: bigint }> = [];

  const first = (peer: `${number}`) => {
    try {
      return doc.getChangeAt({ peer, counter: 0 });
    } catch {
      // Trimmed from a shallow document.
      return undefined;
    }
  };

  for (const peer of ends.keys()) {
    const change = first(peer);
    const dep = change?.deps.length === 1 ? change.deps[0] : undefined;
    const seed = dep && first(dep.peer);

    if (
      change?.message &&
      change.timestamp > 0 &&
      isAgentSubject(change.message) &&
      dep &&
      seed?.deps.length === 0 &&
      seed.timestamp === 0 &&
      ends.get(dep.peer) === dep.counter + 1
    ) {
      marks.push({
        madeAt:
          change.timestamp >= 1_000_000_000_000
            ? change.timestamp
            : change.timestamp * 1000,
        agent: canonicalizeScheme(change.message),
        peer: BigInt(peer),
      });
    }
  }

  return marks
    .sort((a, b) =>
      a.madeAt !== b.madeAt ? a.madeAt - b.madeAt : a.peer < b.peer ? -1 : 1,
    )
    .map(({ madeAt, agent }) => ({ madeAt, agent }));
}

/**
 * When a slot was last made (ms). Compared with a destroy: a slot that was
 * destroyed and made again carries a mark from after it, a stale copy does not.
 */
export function slotMadeAt(doc: LoroDoc): number | undefined {
  return slotMarks(doc).at(-1)?.madeAt;
}

/** {@link slotMadeAt} of a snapshot or a whole update. */
export function slotMadeAtOf(update: Uint8Array): number | undefined {
  const { LoroDoc: LoroDocClass } = LoroLoader.Loro;

  try {
    const doc = new LoroDocClass();
    doc.import(update);

    return slotMadeAt(doc);
  } catch {
    return undefined;
  }
}
