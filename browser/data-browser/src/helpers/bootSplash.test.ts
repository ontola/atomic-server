import { afterEach, describe, expect, it, vi } from 'vitest';
import { afterNextPaint } from './bootSplash';

describe('afterNextPaint', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('resolves after the timeout when animation frames never fire', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', () => 0);

    let done = false;
    void afterNextPaint(500).then(() => {
      done = true;
    });

    await vi.advanceTimersByTimeAsync(499);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect(done).toBe(true);
  });

  it('resolves on the second frame when frames fire', async () => {
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => {
      queueMicrotask(cb);

      return 0;
    });

    await expect(afterNextPaint(10_000)).resolves.toBeUndefined();
  });
});
