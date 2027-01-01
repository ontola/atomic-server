import { blake3 } from '@noble/hashes/blake3.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import type { LoroDoc, LoroList, OpId, VersionVector } from 'loro-crdt';
import { jcs } from './jcs.js';
import { LoroLoader } from './loro-loader.js';
import { core } from './ontologies/core.js';
import { server } from './ontologies/server.js';
import { canonicalizeScheme } from './subject.js';

/**
 * The start content of a private drive ("home").
 *
 * Every device derives the same subject for it, so a device that has not
 * received the home yet makes a second one, and Loro merges the two. A value
 * set the ordinary way then competes with the real one: of two lists made for
 * the same property one is hidden, picked by a random peer ID.
 *
 * So each property is written as its own first operation (Lamport time 0) under
 * a small peer ID made from its content. Whatever a person ever wrote wins from
 * it, and two devices that write the same get the same operations: the lists
 * are then one list. See `planning/deterministic-personal-drive.md`. The hash
 * and the operations are permanent: a change makes devices disagree.
 */
export type HomeSeed = Record<string, string | string[]>;

const CONTEXT = 'atomic home seed v1';

/** The lists people fill on their home. It lists itself among the drives. */
const homeLists = (home: string): Record<string, string[]> => ({
  [server.properties.drives]: [canonicalizeScheme(home)],
  [core.properties.sharedWithMe]: [],
  'https://atomicdata.dev/properties/favorites': [],
});

/** In the document next to `properties`: which entries of a hidden list were
 *  put back on the visible one, so that one taken off it later stays off. */
const MOVED = 'homeSeedMoved';

/** 32 bits, so it loses from an ordinary random 64-bit peer ID. */
function seedPeer(prop: string, value: string | string[]): `${number}` {
  const hash = blake3(utf8ToBytes(`${CONTEXT}\n${jcs([prop, value])}`));

  return `${new DataView(hash.buffer, hash.byteOffset).getUint32(0)}`;
}

export function buildHomeSeed(home: string, seed: HomeSeed): Uint8Array[] {
  const { LoroDoc: LoroDocClass, LoroList: LoroListClass } = LoroLoader.Loro;

  return Object.entries({ ...homeLists(home), ...seed }).map(
    ([prop, value]) => {
      const doc = new LoroDocClass();
      doc.setPeerId(seedPeer(prop, value));
      const map = doc.getMap('properties');

      if (Array.isArray(value)) {
        const list = map.setContainer(prop, new LoroListClass());
        for (const item of value) list.push(item);
      } else {
        map.set(prop, value);
      }

      doc.commit({ timestamp: 0 });

      return doc.export({ mode: 'update' });
    },
  );
}

const isMoved = (doc: LoroDoc, prop: string, entry: string): boolean =>
  !!doc.getMap(MOVED).get(`${prop} ${canonicalizeScheme(entry)}`);

/** The operation that made a list, which its container ID names. */
function madeBy(list: string): OpId {
  const [counter, peer] = list.slice('cid:'.length).split(/[@:]/);

  return { peer: peer as `${number}`, counter: Number(counter) };
}

/**
 * Puts hidden entries on the visible list, and marks them as moved. Devices
 * that do this at the same time write the same operations, so each is listed
 * once: they follow from the entry and the list alone, as in
 * {@link buildHomeSeed}.
 */
function putBack(
  doc: LoroDoc,
  prop: string,
  list: LoroList,
  entries: string[],
) {
  const moved = doc.getMap(MOVED);
  const listed = new Set((list.toJSON() as string[]).map(canonicalizeScheme));
  const subjects = [...new Set(entries.map(canonicalizeScheme))];
  const made = madeBy(list.id);
  const change = doc.getChangeAt(made);

  for (const subject of subjects)
    if (listed.has(subject)) moved.set(`${prop} ${subject}`, true);

  doc.importJsonUpdates({
    schema_version: 1,
    start_version: {},
    peers: null,
    changes: subjects
      .filter(subject => !listed.has(subject))
      .map(subject => ({
        // A high peer ID, so it comes after what is on the list.
        id: `0@${(0xfffffffen << 32n) + BigInt(seedPeer(prop, [list.id, subject]))}`,
        timestamp: 0,
        deps: [`${made.counter}@${made.peer}`],
        lamport: change.lamport + made.counter - change.counter + 1,
        msg: null,
        ops: [
          {
            container: list.id,
            counter: 0,
            content: { type: 'insert', pos: 0, value: [subject] },
          },
          {
            container: `cid:root-${MOVED}:Map`,
            counter: 1,
            content: {
              type: 'insert',
              key: `${prop} ${subject}`,
              value: true,
            },
          },
        ],
      })),
  } as unknown as Parameters<LoroDoc['importJsonUpdates']>[0]);
}

/**
 * Puts what was added to a seeded list on the real home's own list, which has
 * since hidden it. Returns whether that changed the document.
 */
export function listHiddenHomeEntries(home: string, doc: LoroDoc): boolean {
  let changed = false;

  for (const [prop, start] of Object.entries(homeLists(home))) {
    const list = doc.getContainerById(`cid:0@${seedPeer(prop, start)}:List`) as
      | LoroList
      | undefined;
    const visible = doc.getMap('properties').get(prop) as LoroList | undefined;
    if (!list?.isDeleted() || !visible?.id) continue;

    // The native apps replace the whole list on every edit. What is missing
    // from a list written with the entry in view was taken off on purpose.
    let seen: VersionVector;

    try {
      seen = doc.frontiersToVV([madeBy(visible.id)]);
    } catch {
      // Trimmed from a shallow document: unknown, so left alone.
      continue;
    }

    const entries = (list.toJSON() as string[]).filter((entry, index) => {
      const id = list.getIdAt(index);

      return (
        id &&
        !sees(seen, id) &&
        !start.includes(entry) &&
        !isMoved(doc, prop, entry)
      );
    });

    if (entries.length === 0) continue;

    putBack(doc, prop, visible, entries);
    changed = true;
  }

  return changed;
}

const sees = (seen: VersionVector, { peer, counter }: OpId): boolean =>
  (seen.get(peer) ?? 0) > counter;

/** A list that the history of a home has, visible or hidden. */
type PastList = {
  prop: string;
  made: OpId;
  lamport: number;
  /** What its writer had received. */
  seen: VersionVector;
  /** Every entry it ever had, in canonical spelling. */
  entries: Map<string, OpId[]>;
  /** The list on screen when its writer replaced it. */
  replaced?: PastList;
};

/** Loro shows the list with the highest Lamport time, then the highest peer. */
const isLater = (a: PastList, b?: PastList): boolean =>
  !b ||
  (a.lamport === b.lamport
    ? BigInt(a.made.peer) > BigInt(b.made.peer)
    : a.lamport > b.lamport);

/** Whether the lists of a home are ones that {@link buildHomeSeed} did not
 *  start. Those win from a seeded one, so without any there is no damage. */
export const hasUnseededLists = (home: string, doc: LoroDoc): boolean =>
  Object.entries(homeLists(home)).some(([prop, start]) => {
    const list = doc.getMap('properties').get(prop) as LoroList | undefined;

    return !!list?.id && madeBy(list.id).peer !== seedPeer(prop, start);
  });

/**
 * What versions up to 0.42 hid by making a home again: they started it with
 * ordinary lists, and either those or the real ones went out of sight.
 *
 * Walks the whole history. An entry counts as lost when it is on a hidden list
 * and nobody took it off: it was not deleted from any list, and nobody who had
 * it on screen replaced the list by one without it. Never looks at rights.
 */
export function findLostHomeEntries(
  home: string,
  doc: LoroDoc,
): [prop: string, entry: string][] {
  // The history before the trim is gone, and with it the reasons.
  if (doc.isShallow()) return [];

  const starts = homeLists(home);
  const lists = new Map<string, PastList>();
  const deleted = new Set<string>();
  const inserts: { list: string; id: OpId; values: unknown[] }[] = [];

  for (const change of doc.exportJsonUpdates(undefined, undefined, false)
    .changes) {
    const [start, peer] = change.id.split('@') as [string, `${number}`];

    for (const { container, content, counter } of change.ops) {
      const id = { peer, counter };

      if (container === 'cid:root-properties:Map') {
        if (
          content.type === 'insert' &&
          'key' in content &&
          content.key in starts &&
          content.value === `🦜:cid:${counter}@${peer}:List`
        )
          lists.set(`cid:${counter}@${peer}:List`, {
            prop: content.key,
            made: id,
            lamport: change.lamport + counter - Number(start),
            seen: doc.frontiersToVV([id]),
            entries: new Map(),
          });
      } else if ('value' in content && Array.isArray(content.value)) {
        inserts.push({ list: container, id, values: content.value });
      } else if (content.type === 'delete' && 'start_id' in content) {
        const [first, by] = content.start_id.split('@');

        for (let i = 0; i < Math.abs(content.len); i++)
          deleted.add(`${Number(first) + i}@${by}`);
      }
    }
  }

  for (const { list, id, values } of inserts) {
    const entries = lists.get(list)?.entries;
    if (!entries) continue;

    values.forEach((value, i) => {
      if (typeof value !== 'string') return;
      const entry = canonicalizeScheme(value);
      const at = { peer: id.peer, counter: id.counter + i };
      entries.set(entry, [...(entries.get(entry) ?? []), at]);
    });
  }

  const all = [...lists.values()];

  for (const list of all)
    for (const other of all)
      if (
        other !== list &&
        other.prop === list.prop &&
        sees(list.seen, other.made) &&
        isLater(other, list.replaced)
      )
        list.replaced = other;

  const lost: [string, string][] = [];

  for (const [prop, start] of Object.entries(starts)) {
    const visible = doc.getMap('properties').get(prop) as LoroList | undefined;
    const current = visible?.id && lists.get(visible.id);
    if (!current) continue;

    const same = all.filter(list => list.prop === prop);

    const tookOff = (list: PastList, entry: string): boolean => {
      const own = list.entries.get(entry);
      // Deleted here, and not added again.
      if (own) return own.every(id => deleted.has(`${id.counter}@${id.peer}`));

      return !!list.replaced?.entries
        .get(entry)
        ?.some(id => sees(list.seen, id));
    };

    for (const entry of new Set(same.flatMap(l => [...l.entries.keys()])))
      if (
        !current.entries.has(entry) &&
        !start.includes(entry) &&
        !isMoved(doc, prop, entry) &&
        !same.some(list => tookOff(list, entry))
      )
        lost.push([prop, entry]);
  }

  return lost;
}

/** Puts entries of {@link findLostHomeEntries} back on the visible lists. */
export function putBackHomeEntries(
  doc: LoroDoc,
  lost: Record<string, string[]>,
): void {
  for (const [prop, entries] of Object.entries(lost)) {
    const visible = doc.getMap('properties').get(prop) as LoroList | undefined;
    if (visible?.id) putBack(doc, prop, visible, entries);
  }
}
