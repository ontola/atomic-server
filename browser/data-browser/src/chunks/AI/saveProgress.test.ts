import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AtomicUIMessage } from './types';
import { saveProgress } from './saveProgress';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const reply = (text: string): AtomicUIMessage => ({
  id: 'a',
  role: 'assistant',
  parts: [{ type: 'text', text }],
});

it('saves what changed each second, and a long reply less often', () => {
  let message = reply('Hi');
  const save = vi.fn();
  const stop = saveProgress(() => message, save);

  vi.advanceTimersByTime(3000);
  expect(save).toHaveBeenCalledOnce();

  message = reply('x'.repeat(100_000));
  vi.advanceTimersByTime(1000);
  expect(save).toHaveBeenLastCalledWith(message);

  message = reply('y'.repeat(100_000));
  vi.advanceTimersByTime(9000);
  expect(save).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(2000);
  expect(save).toHaveBeenCalledTimes(3);

  stop();
  message = reply('Done');
  vi.advanceTimersByTime(60_000);
  expect(save).toHaveBeenCalledTimes(3);
});
