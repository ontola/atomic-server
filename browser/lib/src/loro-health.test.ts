import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertLoroUsable,
  getLoroPoisoning,
  isLoroTrap,
  LoroUnavailableError,
  markLoroPoisoned,
  onLoroPoisoned,
  resetLoroPoisoningForTests,
} from './loro-health.js';

function trapWithStack(stack: string): WebAssembly.RuntimeError {
  const error = new WebAssembly.RuntimeError('unreachable executed');
  error.stack = stack;

  return error;
}

describe('Loro health', () => {
  afterEach(() => {
    resetLoroPoisoningForTests();
    globalThis.__LORO_WASM_LAST_PANIC__ = undefined;
    vi.restoreAllMocks();
  });

  it('tells each listener once, also one that subscribes later', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const early = vi.fn();
    onLoroPoisoned(early);

    const first = new WebAssembly.RuntimeError('unreachable');
    expect(markLoroPoisoned(first, 'import')).toBe(true);
    expect(markLoroPoisoned(new WebAssembly.RuntimeError('again'))).toBe(false);

    expect(early).toHaveBeenCalledOnce();
    expect(getLoroPoisoning()?.error).toBe(first);

    const late = vi.fn();
    onLoroPoisoned(late);
    expect(late).toHaveBeenCalledWith(
      expect.objectContaining({ error: first, op: 'import' }),
    );
    expect(() => assertLoroUsable('export')).toThrow(LoroUnavailableError);
  });

  it("keeps Loro's panic text with the poisoning", () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    globalThis.__LORO_WASM_LAST_PANIC__ = new Error(
      'panicked at crates/loro-internal/src/loro.rs:2025:37:\nLocking order violation',
    );

    markLoroPoisoned(new WebAssembly.RuntimeError('unreachable'));

    expect(getLoroPoisoning()?.panic).toMatch(/Locking order violation/);
  });

  it('a listener that throws does not keep the others from hearing it', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const after = vi.fn();
    onLoroPoisoned(() => {
      throw new Error('listener bug');
    });
    onLoroPoisoned(after);

    markLoroPoisoned(new WebAssembly.RuntimeError('unreachable'));

    expect(after).toHaveBeenCalledOnce();
  });

  it('an unsubscribed listener is not told', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const listener = vi.fn();
    onLoroPoisoned(listener)();

    markLoroPoisoned(new WebAssembly.RuntimeError('unreachable'));

    expect(listener).not.toHaveBeenCalled();
  });

  it('recognises a trap by the Loro frames on its stack', () => {
    // Firefox, as Sentry received it from app.atomic.place.
    expect(
      isLoroTrap(
        trapWithStack(
          '@https://app.atomic.place/assets/loro_wasm_bg-5ZFyxdCj.wasm:wasm-function[8725]:0x2d8759',
        ),
      ),
    ).toBe(true);
    // Chromium.
    expect(
      isLoroTrap(
        trapWithStack(
          'RuntimeError: unreachable\n    at http://localhost:6747/node_modules/.vite/deps/loro-crdt_web.js:2850:18',
        ),
      ),
    ).toBe(true);
    // atomic-wasm's formula engine traps say nothing about Loro.
    expect(
      isLoroTrap(
        trapWithStack(
          '@https://app.atomic.place/assets/atomic_wasm_bg-abc.wasm:wasm-function[12]:0x10',
        ),
      ),
    ).toBe(false);
    expect(isLoroTrap(new Error('loro-crdt said no'))).toBe(false);
  });
});
