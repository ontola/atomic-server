/**
 * Whether this page's loro-wasm instance can still be used.
 *
 * A Rust panic or abort inside loro-wasm traps the instance
 * (`RuntimeError: unreachable`). The trap skips every destructor, so the locks
 * the call held stay held, and from then on every Loro call traps too, even
 * `new LoroDoc()`. Nothing short of a page load brings the instance back.
 * {@link loroCall} notes the first trap here; the app listens with
 * {@link onLoroPoisoned} to tell the person and stops the work that would only
 * trap again.
 */

/** What is known about the trap that made Loro unusable. */
export interface LoroPoisoning {
  /** The first trap that was seen. */
  error: unknown;
  /** The Loro call that trapped, when it went through `loroCall`. */
  op?: string;
  /** Loro's panic text (`panicked at file:line: message`), when it had one.
   *  An abort, such as running out of memory, may leave none. */
  panic?: string;
}

/**
 * Thrown in place of a Loro call once Loro is unusable. Calling into the
 * trapped instance would only trap again, with a bare `RuntimeError` that
 * error reporting cannot tell apart from the first one.
 */
export class LoroUnavailableError extends Error {
  public constructor(op: string) {
    super(`Loro is unavailable after an earlier crash; skipped ${op}`);
    this.name = 'LoroUnavailableError';
  }
}

let poisoning: LoroPoisoning | undefined;
const listeners = new Set<(poisoning: LoroPoisoning) => void>();

declare global {
  // Set by loro-crdt >= 1.14 just before a panic traps the instance.
  var __LORO_WASM_LAST_PANIC__: unknown;
}

/** Loro's own text for the panic behind a trap, if it left one. */
export function loroPanicText(): string | undefined {
  const panic = globalThis.__LORO_WASM_LAST_PANIC__;

  if (panic instanceof Error) return panic.message;
  if (typeof panic === 'string') return panic;

  return undefined;
}

function isRuntimeError(error: unknown): boolean {
  return (
    typeof WebAssembly !== 'undefined' &&
    error instanceof WebAssembly.RuntimeError
  );
}

/**
 * Whether `error` is a trap of the loro-wasm instance, judged without knowing
 * which call raised it: a `RuntimeError` whose stack runs through loro's wasm
 * or glue. The page has a second wasm module (atomic-wasm, for formulas and
 * key derivation) whose traps say nothing about Loro.
 */
export function isLoroTrap(error: unknown): boolean {
  if (!isRuntimeError(error)) return false;

  const stack = (error as Error).stack ?? '';

  return /loro[_-]wasm|loro-crdt/i.test(stack);
}

export function isLoroPoisoned(): boolean {
  return poisoning !== undefined;
}

export function getLoroPoisoning(): LoroPoisoning | undefined {
  return poisoning;
}

/**
 * Record that Loro trapped. Only the first call counts; it tells every
 * {@link onLoroPoisoned} listener. Returns whether this call was the first.
 */
export function markLoroPoisoned(error: unknown, op?: string): boolean {
  if (poisoning) return false;

  const panic = loroPanicText();
  poisoning = {
    error,
    ...(op !== undefined && { op }),
    ...(panic !== undefined && { panic }),
  };

  console.error(
    '[loro] The Loro engine crashed; this page has to be reloaded.',
    error,
  );

  for (const listener of listeners) {
    try {
      listener(poisoning);
    } catch (e) {
      console.error('[loro] poisoning listener failed', e);
    }
  }

  return true;
}

/**
 * Call `listener` once, when Loro becomes unusable, or right away if it
 * already is. Returns a function that removes the listener.
 */
export function onLoroPoisoned(
  listener: (poisoning: LoroPoisoning) => void,
): () => void {
  if (poisoning) {
    listener(poisoning);

    return () => undefined;
  }

  const once = (p: LoroPoisoning) => {
    listeners.delete(once);
    listener(p);
  };

  listeners.add(once);

  return () => listeners.delete(once);
}

/** Throws {@link LoroUnavailableError} once Loro is unusable. */
export function assertLoroUsable(op: string): void {
  if (poisoning) throw new LoroUnavailableError(op);
}

/** @internal Tests only: forget an earlier poisoning. */
export function resetLoroPoisoningForTests(): void {
  poisoning = undefined;
  listeners.clear();
}
