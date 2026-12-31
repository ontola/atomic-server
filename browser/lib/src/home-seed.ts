import { blake3 } from '@noble/hashes/blake3.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import type { LoroDoc, LoroList } from 'loro-crdt';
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

/** In the document next to `properties`: which entries of a hidden seeded list
 *  are on the visible one, so that one taken off it later stays off. */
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

/**
 * What was put on a seeded list that the real home's own list has since
 * hidden, by property. Marks it as moved: the caller adds it to the visible
 * list and saves both.
 */
export function takeHiddenHomeEntries(
  home: string,
  doc: LoroDoc,
): [prop: string, entries: string[]][] {
  const found: [string, string[]][] = [];

  for (const [prop, start] of Object.entries(homeLists(home))) {
    const list = doc.getContainerById(`cid:0@${seedPeer(prop, start)}:List`) as
      | LoroList
      | undefined;
    const visible = doc.getMap('properties').get(prop) as LoroList | undefined;
    if (!list?.isDeleted() || !visible?.id) continue;

    // The native apps replace the whole list on every edit. What is missing
    // from a list written with the entry in view was taken off on purpose.
    const [counter, peer] = visible.id.slice('cid:'.length).split(/[@:]/);
    let seen;

    try {
      seen = doc.frontiersToVV([
        { peer: peer as `${number}`, counter: Number(counter) },
      ]);
    } catch {
      // Trimmed from a shallow document: unknown, so left alone.
      continue;
    }

    const moved = doc.getMap(MOVED);
    const entries = (list.toJSON() as string[]).filter((entry, index) => {
      const id = list.getIdAt(index);

      return (
        id &&
        (seen.get(id.peer) ?? 0) <= id.counter &&
        !start.includes(entry) &&
        !moved.get(`${prop} ${canonicalizeScheme(entry)}`)
      );
    });
    if (entries.length === 0) continue;

    for (const entry of entries)
      moved.set(`${prop} ${canonicalizeScheme(entry)}`, true);
    found.push([prop, entries]);
  }

  return found;
}
