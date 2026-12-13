/**
 * Undo for a span of changes in a resource's document that are saved
 * already (an edit by the assistant): only those changes are taken back.
 */
import type {
  ContainerID,
  Diff,
  Frontiers,
  LoroDoc,
  LoroList,
  LoroMap,
  PeerID,
  VersionVector,
} from 'loro-crdt';
import { LoroLoader } from './loro-loader.js';
import type { Store } from './store.js';

/** Changes in a document: the versions before and after them. */
export type Span = { before: Frontiers; after: Frontiers };

/**
 * Takes back the changes of a span and nothing else, like `git revert`: what
 * was changed after them, here or by someone else, stays. Saved like any
 * edit.
 */
export async function undoSpan(
  store: Store,
  subject: string,
  span: Span,
): Promise<void> {
  const resource = await store.getResource(subject);
  const doc = resource.getLoroDoc();

  if (!doc) throw new Error('Loro is not available.');

  resource.sealPendingEdits();
  resource.markDirty();
  undoSpanIn(doc, span);
  resource.sealPendingEdits();
  await resource.save();
}

/**
 * Writes the inverse of a span's changes into `doc`, as new changes, and
 * leaves what was changed after the span.
 *
 * - **Maps** (the properties, a node's attributes). A key the span set gets
 *   its earlier value back, written as a change of now, so it also holds
 *   against an earlier undo of the same key. A key whose value is no longer
 *   what the span left there (set again later, or a list or text in it
 *   changed inside) keeps what it has. A property and its datatype tag go
 *   together.
 * - **Lists and text** (an array property, a document's paragraphs and their
 *   text). The inverse is made on a copy of the document as the span left it
 *   and merged in like a collaborator's changes, so the CRDT places it among
 *   the later ones: what the span added goes and what it removed comes back
 *   where it was, whatever was typed or added around it since. An item the
 *   span added to a list stays when it was changed inside later (a
 *   paragraph the assistant added and the person typed in).
 *
 * Where it is not exact. Characters typed later inside text the span added
 * stay, without the text around them. "Changed later" compares values, so a
 * change of formatting alone does not keep a text the span replaced as a
 * whole, and a value set later to exactly what the span left is taken back
 * with it. A change made elsewhere at the same time and not yet received
 * merges as any two concurrent changes do.
 */
export function undoSpanIn(doc: LoroDoc, { before, after }: Span): void {
  const { isContainer } = LoroLoader.Loro;
  const fork = doc.forkAt(after);
  const inverse = fork.diff(after, before, false);
  const byId = new Map(inverse);

  /** As the span left it against now: was this value changed since? */
  const changedLater = (then: unknown, id: ContainerID, key?: string) => {
    const container = doc.getContainerById(id);
    const now =
      key === undefined
        ? container
        : (container as LoroMap | undefined)?.get(key);

    return !sameValue(plain(then), plain(now));
  };

  const keyChangedLater = (id: ContainerID, key: string) =>
    changedLater(
      (fork.getContainerById(id) as LoroMap | undefined)?.get(key),
      id,
      key,
    );

  /** The containers a diff creates, which its values name. */
  const made = (diff: Diff): ContainerID[] => {
    const values =
      diff.type === 'map'
        ? Object.values(diff.updated)
        : diff.type === 'list'
          ? diff.diff.flatMap(step => step.insert ?? [])
          : [];

    return values.filter(isContainer).map(value => value.id);
  };

  const nested = new Set(inverse.flatMap(([, diff]) => made(diff)));
  /** A diff with those of the containers it creates, which must go along. */
  const withMade = (id: ContainerID, diff: Diff): [ContainerID, Diff][] => [
    [id, diff],
    ...made(diff).flatMap(child =>
      byId.has(child) ? withMade(child, byId.get(child)!) : [],
    ),
  ];

  const here: [ContainerID, Diff][] = [];
  const merged: [ContainerID, Diff][] = [];

  for (const [id, diff] of inverse) {
    if (nested.has(id)) continue;

    if (diff.type === 'map') {
      const twin =
        id === PROPERTIES ? DATATYPES : id === DATATYPES ? PROPERTIES : id;
      const updated = Object.fromEntries(
        Object.entries(diff.updated).filter(
          ([key]) => !keyChangedLater(id, key) && !keyChangedLater(twin, key),
        ),
      );
      const map = doc.getContainerById(id) as LoroMap | undefined;

      if (map && !map.isDeleted() && Object.keys(updated).length > 0) {
        here.push(...withMade(id, { ...diff, updated }));
      }
    } else if (diff.type === 'list') {
      const list = fork.getContainerById(id) as LoroList | undefined;
      const steps: typeof diff.diff = [];
      let at = 0;

      for (const step of diff.diff) {
        if (step.delete === undefined) {
          steps.push(step);
          at += step.retain ?? 0;
          continue;
        }

        // One by one: an item that was changed inside since is not removed.
        for (let i = 0; i < step.delete; i++) {
          const item = list?.get(at + i);
          const keep = isContainer(item) && changedLater(item, item.id);
          steps.push(keep ? { retain: 1 } : { delete: 1 });
        }

        at += step.delete;
      }

      merged.push(...withMade(id, { ...diff, diff: steps }));
    } else {
      merged.push([id, diff]);
    }
  }

  if (merged.length > 0) {
    fork.applyDiff(merged);
    fork.commit();
    doc.import(
      fork.export({ mode: 'update', from: fork.frontiersToVV(after) }),
    );
  }

  if (here.length > 0) {
    doc.applyDiff(here);
    // Left for the caller to commit. An open rich-text editor takes changes
    // made here, outside it, only from an import or under this origin.
    doc.setNextCommitOrigin('undo');
  }
}

/**
 * The span of the changes a peer made to `doc` with counters `start` up to
 * `end`: from what the first builds on to the last.
 */
export function spanOfPeer(
  doc: LoroDoc,
  peer: PeerID,
  start: number,
  end: number,
): Span {
  const first = doc.getChangeAt({ peer, counter: start });

  return {
    // Loro joins a peer's changes: the one at `start` may begin earlier.
    before:
      first.counter === start ? first.deps : [{ peer, counter: start - 1 }],
    after: [{ peer, counter: end - 1 }],
  };
}

/**
 * The span of what was changed in `doc` itself (typed, or written by a tool
 * of this tab) since `version`, or nothing when it was not changed. Take
 * `doc.oplogVersion()` right before the change.
 */
export function spanSince(
  doc: LoroDoc,
  version: VersionVector,
): Span | undefined {
  const peer = doc.peerIdStr;
  const start = version.get(peer) ?? 0;
  const end = doc.oplogVersion().get(peer) ?? 0;

  return end > start ? spanOfPeer(doc, peer, start, end) : undefined;
}

const PROPERTIES = 'cid:root-properties:Map' as ContainerID;
const DATATYPES = 'cid:root-datatypes:Map' as ContainerID;

/** A value without its container: what `toJSON` gives. */
function plain(value: unknown): unknown {
  return LoroLoader.Loro.isContainer(value) ? value.toJSON() : value;
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;

  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;

  const keys = Object.keys(a);

  return (
    keys.length === Object.keys(b).length &&
    keys.every(key =>
      sameValue(
        (a as Record<string, unknown>)[key],
        (b as Record<string, unknown>)[key],
      ),
    )
  );
}
