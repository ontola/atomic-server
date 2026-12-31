import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appErrorReporter } from './appErrorReporter';

describe('appErrorReporter', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  const error = (message: string) => ({ phase: 'runtime' as const, message });

  it('sends each different error once per moment, with its count', async () => {
    const send = vi.fn(async (_errors: unknown[]) => undefined);
    const reporter = appErrorReporter(send);
    for (let i = 0; i < 100; i++) reporter.report(error('again'));
    reporter.report({ phase: 'console', message: 'again', stack: 's' });
    expect(send).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2500);
    expect(send.mock.calls).toEqual([
      [
        [
          { phase: 'runtime', message: 'again', stack: undefined, count: 100 },
          { phase: 'console', message: 'again', stack: 's', count: 1 },
        ],
      ],
    ]);

    // Nothing new, nothing sent.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('is bounded in number and size', async () => {
    const send = vi.fn(async (_errors: { message: string }[]) => undefined);
    const reporter = appErrorReporter(send);
    for (let i = 0; i < 500; i++) reporter.report(error(`${i}`.repeat(2000)));
    reporter.flush();
    expect(send.mock.calls[0][0]).toHaveLength(20);
    expect(send.mock.calls[0][0][19].message).toHaveLength(1000);

    reporter.report(error('one more'));
    reporter.flush();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('stops after a failure to send, without an error of its own', async () => {
    const send = vi.fn(async () => Promise.reject(new Error('offline')));
    const reporter = appErrorReporter(send);
    reporter.report(error('a'));
    await vi.advanceTimersByTimeAsync(2500);
    reporter.report(error('b'));
    await vi.advanceTimersByTimeAsync(2500);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
