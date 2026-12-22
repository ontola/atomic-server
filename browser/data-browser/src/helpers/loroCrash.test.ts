import { describe, expect, it, vi } from 'vitest';
import type * as Sentry from '@sentry/react';
import { LoroUnavailableError } from '@tomic/react';
import { filterLoroCrashEvent } from './loroCrash';

const loroFrames = {
  frames: [
    {
      filename:
        '/assets/loro_wasm_bg-5ZFyxdCj.wasm:wasm-function[4872]:0x282e8d',
    },
  ],
};

function trapEvent(stacktrace = loroFrames): Sentry.Event {
  return {
    exception: {
      values: [
        { type: 'RuntimeError', value: 'unreachable executed', stacktrace },
      ],
    },
  };
}

describe('filterLoroCrashEvent', () => {
  it('drops a Loro trap and marks Loro crashed, which sends the one report', () => {
    const mark = vi.fn();
    const trap = new WebAssembly.RuntimeError('unreachable executed');
    trap.stack = '@https://app.atomic.place/assets/loro_wasm_bg-5Z.wasm:1';

    expect(filterLoroCrashEvent(trapEvent(), trap, mark)).toBeNull();
    expect(mark).toHaveBeenCalledWith(trap);
  });

  it('recognises a trap by its frames when the error object is gone', () => {
    const mark = vi.fn();

    expect(filterLoroCrashEvent(trapEvent(), undefined, mark)).toBeNull();
    expect(mark).toHaveBeenCalledOnce();
  });

  it('lets the tagged report through', () => {
    const event = { ...trapEvent(), tags: { loroCrash: 'true' } };

    expect(filterLoroCrashEvent(event, undefined, vi.fn())).toBe(event);
  });

  it('drops calls skipped after the crash without marking anything', () => {
    const mark = vi.fn();
    const event: Sentry.Event = {
      exception: { values: [{ type: 'LoroUnavailableError' }] },
    };

    expect(
      filterLoroCrashEvent(event, new LoroUnavailableError('import'), mark),
    ).toBeNull();
    expect(mark).not.toHaveBeenCalled();
  });

  it('leaves other errors alone, also traps of the other wasm module', () => {
    const mark = vi.fn();
    const other = trapEvent({
      frames: [
        { filename: '/assets/atomic_wasm_bg-abc.wasm:wasm-function[1]' },
      ],
    });
    const plain: Sentry.Event = {
      exception: { values: [{ type: 'TypeError', value: 'x is undefined' }] },
    };

    expect(filterLoroCrashEvent(other, undefined, mark)).toBe(other);
    expect(filterLoroCrashEvent(plain, new TypeError('x'), mark)).toBe(plain);
    expect(mark).not.toHaveBeenCalled();
  });
});
