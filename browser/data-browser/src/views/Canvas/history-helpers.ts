// @wc-ignore-file
import { parseCanvasStrokes, type CanvasStroke } from '@tomic/lib';
import type { JSONValue } from '@tomic/lib';

/**
 * Pixels of horizontal pointer travel that map to scrubbing through the
 * entire history timeline. Matches Flutter's `_onUndoPanDelta`.
 */
export const SCRUB_PIXELS_PER_HISTORY = 300;
export const SCRUB_DRAG_THRESHOLD = 5;

/** Number of steps in memory. Persisted history also has a byte budget. */
export const UNDO_STACK_LIMIT = 200;
const MAX_HISTORY_BYTES = 2 * 1024 * 1024;
const CHECKPOINT_INTERVAL = 32;

/** Maximum recoverable discarded branches kept per canvas. */
export const BRANCH_LIMIT = 20;

/**
 * How long the version overlay stays interactive after a scrub release, so
 * the user can still hover / click a branch thumbnail. Matches Flutter's
 * 3-second auto-dismiss.
 */
export const BRANCH_GRACE_MS = 3000;

export type StrokeSnapshot = CanvasStroke[];

export type HistoryStacks = {
  undo: StrokeSnapshot[];
  redo: StrokeSnapshot[];
};

/**
 * A version the user abandoned by editing after undoing — the leaf of a
 * discarded redo branch. Stored as a full stroke snapshot (matching
 * Flutter's `DiscardedBranch`) so it can be restored wholesale.
 */
export type DiscardedBranch = {
  id: string;
  strokes: StrokeSnapshot;
};

export type CanvasHistoryState = HistoryStacks & {
  branches: DiscardedBranch[];
  /**
   * Whether undo steps have already been reconstructed from the Loro
   * history for this canvas on this device. That reconstruction is
   * expensive, and it legitimately yields zero steps for a canvas with no
   * prior state — without this flag those canvases re-run it on every open.
   */
  bootstrapped: boolean;
};

const historyStorageKey = (subject: string) => `canvas-undo:${subject}`;

// A step keeps the unchanged prefix of its predecessor, then appends the
// remaining strokes. Periodic full steps bound the dependency chain. Both
// snapshots and paths are immutable once committed by the canvas editor.
type Step = [keep: number, append: StrokeSnapshot];

function sameStroke(a: CanvasStroke, b: CanvasStroke) {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

function pack(stack: StrokeSnapshot[]): Step[] {
  return stack.map((strokes, index) => {
    let keep = 0;

    if (index % CHECKPOINT_INTERVAL !== 0) {
      const previous = stack[index - 1];
      while (
        keep < strokes.length &&
        keep < previous.length &&
        sameStroke(strokes[keep], previous[keep])
      )
        keep++;
    }

    return [keep, strokes.slice(keep)];
  });
}

function unpack(steps: Step[]): StrokeSnapshot[] {
  let previous: StrokeSnapshot = [];

  return steps.map(([keep, append]) => {
    if (
      !Number.isInteger(keep) ||
      keep < 0 ||
      keep > previous.length ||
      !Array.isArray(append)
    ) {
      throw new Error('Invalid canvas history');
    }

    previous = previous.slice(0, keep).concat(append);

    return previous;
  });
}

type PackedHistory = Omit<CanvasHistoryState, 'undo' | 'redo'> & {
  version: 2;
  base?: StrokeSnapshot;
  undo: Step[];
  redo: Step[];
};

const emptyHistory = (): CanvasHistoryState => ({
  undo: [],
  redo: [],
  branches: [],
  bootstrapped: false,
});

export function loadCanvasHistory(
  subject: string,
  current?: StrokeSnapshot,
): CanvasHistoryState {
  try {
    const raw = localStorage.getItem(historyStorageKey(subject));
    if (!raw) return emptyHistory();
    const saved = JSON.parse(raw) as
      | PackedHistory
      | Partial<CanvasHistoryState>;

    if ('version' in saved) {
      if (saved.version !== 2 || !Array.isArray(saved.branches))
        return emptyHistory();

      if (current && saved.base && !strokesEqual(saved.base, current)) {
        // A second device has edited the document. An old undo step would
        // replace its changes. Keep explicit branch recovery available.
        return {
          ...emptyHistory(),
          branches: saved.branches,
          bootstrapped: true,
        };
      }

      return {
        undo: unpack(saved.undo),
        redo: unpack(saved.redo),
        branches: saved.branches,
        bootstrapped: saved.bootstrapped,
      };
    }

    // Migrate old full snapshots on the next write.
    return {
      undo: Array.isArray(saved.undo) ? saved.undo : [],
      redo: Array.isArray(saved.redo) ? saved.redo : [],
      branches: Array.isArray(saved.branches)
        ? saved.branches.filter(
            b => b && typeof b.id === 'string' && Array.isArray(b.strokes),
          )
        : [],
      bootstrapped: saved.bootstrapped === true,
    };
  } catch {
    return emptyHistory();
  }
}

export function saveCanvasHistory(
  subject: string,
  state: CanvasHistoryState,
  base?: StrokeSnapshot,
): void {
  // A full origin can have less space than the per-canvas budget. Retry
  // with the nearest steps, leaving the live stacks untouched.
  let { undo, redo, branches } = state;

  while (true) {
    try {
      const packed: PackedHistory = {
        version: 2,
        base,
        undo: pack(undo),
        redo: pack(redo),
        branches,
        bootstrapped: state.bootstrapped,
      };
      const raw = JSON.stringify(packed);

      if (new TextEncoder().encode(raw).byteLength <= MAX_HISTORY_BYTES) {
        localStorage.setItem(historyStorageKey(subject), raw);

        return;
      }
    } catch (error) {
      if (
        !(
          error instanceof DOMException &&
          error.name === /* @wc-ignore */ 'QuotaExceededError'
        )
      )
        return;
    }

    if (undo.length <= 1 && redo.length <= 1 && !branches.length) return;
    undo = undo.slice(Math.floor(undo.length / 2));
    redo = redo.slice(Math.floor(redo.length / 2));
    branches = branches.slice(Math.ceil(branches.length / 2));
  }
}

/** Copy the list only. Edits replace complete strokes, never mutate paths.
 * A fresh Loro read reconstructs identical points, so reuse the previous
 * stroke when it has the same value. */
export function cloneStrokes(
  strokes: StrokeSnapshot,
  previous?: StrokeSnapshot,
): StrokeSnapshot {
  if (!previous) return strokes.slice();

  return strokes.map((stroke, i) =>
    previous[i] && sameStroke(previous[i], stroke) ? previous[i] : stroke,
  );
}

/** Structural equality of two stroke lists (order-sensitive). */
export function strokesEqual(a: StrokeSnapshot, b: StrokeSnapshot): boolean {
  return (
    a === b ||
    (a.length === b.length && a.every((stroke, i) => sameStroke(stroke, b[i])))
  );
}

/**
 * The full scrubbable timeline: every undo target, the current state, and
 * every redo target (nearest-future last on the redo stack, so reversed
 * here to read oldest → newest).
 */
export function timelineOf(
  stacks: HistoryStacks,
  current: StrokeSnapshot,
): StrokeSnapshot[] {
  return [...stacks.undo, current, ...[...stacks.redo].reverse()];
}

/**
 * Map a horizontal drag distance to a timeline index. Dragging the full
 * `SCRUB_PIXELS_PER_HISTORY` sweeps the entire timeline, so scrub speed is
 * proportional to history length (Flutter parity).
 */
export function scrubIndexFor(
  startIndex: number,
  dx: number,
  total: number,
): number {
  const idx = Math.round(startIndex + (dx / SCRUB_PIXELS_PER_HISTORY) * total);

  return Math.max(0, Math.min(total - 1, idx));
}

/**
 * Rebuild the undo / redo stacks for a given position on the timeline.
 * Everything before `index` becomes undoable, everything after becomes
 * redoable — so stepping after a scrub walks the same timeline instead of
 * discarding the future.
 */
export function stacksAt(
  timeline: StrokeSnapshot[],
  index: number,
): HistoryStacks {
  return {
    undo: timeline.slice(0, index),
    redo: timeline.slice(index + 1).reverse(),
  };
}

/**
 * Add `strokes` as a recoverable branch leaf. Empty and duplicate
 * snapshots are skipped; the oldest branch is dropped beyond
 * `BRANCH_LIMIT`. Returns a new array (input is not mutated).
 */
export function archiveBranch(
  branches: DiscardedBranch[],
  strokes: StrokeSnapshot,
): DiscardedBranch[] {
  if (strokes.length === 0) return branches;

  if (branches.some(b => strokesEqual(b.strokes, strokes))) return branches;

  const next = [
    ...branches,
    { id: crypto.randomUUID(), strokes: cloneStrokes(strokes) },
  ];

  return next.slice(-BRANCH_LIMIT);
}

/**
 * Reconstruct undo steps for a canvas that has Loro history but no local
 * snapshot state (first open on this device). `getLoroHistory()` now
 * yields one causally-ordered version per list edit (each mutation
 * commits with a unique `e-` token), but docs written before that fix —
 * and unmessaged ops in general — still collapse into one bucket, so
 * stay defensive: parse every version's strokeData, drop states
 * identical to the current one, and dedupe consecutive repeats. Every
 * surviving entry is a real, distinct prior state.
 */
export function bootstrapUndoSteps(
  versionStrokeData: (JSONValue | undefined)[],
  current: StrokeSnapshot,
): StrokeSnapshot[] {
  const steps: StrokeSnapshot[] = [];

  for (const raw of versionStrokeData) {
    const state = parseCanvasStrokes(raw);

    if (strokesEqual(state, current)) continue;

    if (steps.length > 0 && strokesEqual(steps[steps.length - 1], state)) {
      continue;
    }

    steps.push(cloneStrokes(state, steps.at(-1)));
  }

  return steps.slice(-UNDO_STACK_LIMIT);
}
