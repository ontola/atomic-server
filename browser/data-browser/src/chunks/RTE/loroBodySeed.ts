import { blake3 } from '@noble/hashes/blake3.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import type { Node, Schema } from '@tiptap/pm/model';
import { LoroDoc, LoroList, LoroMap } from 'loro-crdt';

/**
 * The first, empty body of a document (#3416).
 *
 * `LoroSyncPlugin` writes the body of a page nobody wrote yet as new
 * containers under the `doc` root: its `attributes` map, its `children` list
 * and the empty paragraph in it. Two devices that open the page before either
 * has the other's body each make their own, and two containers made
 * separately under one key do not merge: one is shown, the other is hidden,
 * with what was typed into it.
 *
 * So the empty body is written as a *seed*, the same way as the private
 * drive's lists (`browser/lib/src/home-seed.ts`,
 * `planning/deterministic-personal-drive.md`): one change at Lamport time 0,
 * timestamp 0, under a 32-bit peer ID that is a hash of the body. Two devices
 * that seed the same body write the same operations, so they have one
 * `children` list, and what each types lands in it side by side. Anything
 * written the ordinary way, such as a body made by an older version, wins
 * from the seed, as before. The history and the creation metadata skip it
 * (`isSeedChange` in `@tomic/lib`).
 *
 * The hash input and the operations are permanent: a device whose seed
 * differs makes its own containers again. Change {@link CONTEXT} only on
 * purpose, and never the order of the writes in {@link writeNode}.
 */
const CONTEXT = 'atomic document body seed v1';

/** The Loro root that loro-prosemirror keeps the body in (`ROOT_DOC_KEY`). */
const ROOT = 'doc';

/** What {@link writeNode} writes, as JSON: editors whose schemas differ only
 *  in attributes that are null here seed the same body. */
const written = (node: Node): unknown => [
  node.type.name,
  Object.entries(node.attrs).filter(([, value]) => value !== null),
  node.children.map(written),
];

/** 32 bits, so it loses from an ordinary random 64-bit peer ID. */
function seedPeer(body: Node): `${number}` {
  const hash = blake3(
    utf8ToBytes(`${CONTEXT}\n${JSON.stringify(written(body))}`),
  );

  return `${new DataView(hash.buffer, hash.byteOffset).getUint32(0)}`;
}

/** The layout loro-prosemirror reads and writes (`createLoroMap`): the node
 *  name, then its non-null attributes, then its children. */
function writeNode(map: LoroMap, node: Node): void {
  map.set('nodeName', node.type.name);

  const attributes = map.setContainer('attributes', new LoroMap());

  for (const [key, value] of Object.entries(node.attrs))
    if (value !== null) attributes.set(key, value);

  const children = map.setContainer('children', new LoroList());

  node.forEach(child =>
    writeNode(children.insertContainer(children.length, new LoroMap()), child),
  );
}

/** The seed of `body`, as a Loro update; undefined for a body with text. */
export function buildBodySeed(body: Node): Uint8Array | undefined {
  let hasText = false;
  body.descendants(node => {
    hasText ||= node.isText;
  });

  if (hasText) return undefined;

  const seed = new LoroDoc();
  seed.setPeerId(seedPeer(body));
  writeNode(seed.getMap(ROOT), body);
  seed.commit({ timestamp: 0 });

  return seed.export({ mode: 'update' });
}

/** Whether `doc` has no body yet: nobody, on any device, wrote one. */
export const hasNoBody = (doc: Pick<LoroDoc, 'getMap'>): boolean =>
  doc.getMap(ROOT).size === 0;

const seeds = new WeakMap<Schema, Uint8Array | undefined>();

/** The seed of the empty body of `schema`; undefined if it has none. */
export function emptyBodySeed(schema: Schema): Uint8Array | undefined {
  if (!seeds.has(schema)) {
    const body = schema.topNodeType.createAndFill();
    seeds.set(schema, body ? buildBodySeed(body) : undefined);
  }

  return seeds.get(schema);
}

/**
 * Puts the empty body of `schema` in `doc`, if it has none. Returns whether it
 * did. The operations are imported, not made by this device, so they reach
 * the server with the next commit of this document.
 */
export function seedEmptyBody(
  doc: Pick<LoroDoc, 'getMap' | 'import'>,
  schema: Schema,
): boolean {
  const seed = emptyBodySeed(schema);

  if (!seed || !hasNoBody(doc)) return false;

  doc.import(seed);

  return true;
}
