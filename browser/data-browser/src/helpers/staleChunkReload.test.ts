// @vitest-environment jsdom
import type * as Sentry from '@sentry/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  forgetBootRetry,
  handleStaleChunk,
  holdDuringReload,
} from './staleChunkReload';

function memoryStorage(): Storage {
  const data = new Map<string, string>();

  return {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: key => void data.delete(key),
  } as Storage;
}

/** A chunk that did not load, as Vite reports it. */
const failure = () => ({ payload: new Error('Failed to fetch the module') });

const report: Sentry.Event = { message: 'report' };

/** What Sentry gets now for this error: the report, or nothing (yet). */
function reported(error: unknown): Promise<unknown> {
  return Promise.race([
    holdDuringReload(report, error),
    Promise.resolve().then(() => 'held'),
  ]);
}

const covered = () => document.getElementById('boot-splash')!.dataset.reloading;

describe('handleStaleChunk', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = '<div id="boot-splash"></div>';
  });

  afterEach(() => {
    // Ends the wait for the reload, which outlives a test.
    vi.runAllTimers();
    vi.useRealTimers();
  });

  it('reloads the first time, without an error page or a report', async () => {
    const { payload } = failure();
    const reload = vi.fn();
    // Vite gives `undefined` for the module when this is prevented.
    const event = { payload, preventDefault: vi.fn() };

    handleStaleChunk(event, reload, () => memoryStorage());

    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalledOnce();
    expect(covered()).toBeDefined();
    expect(await reported(payload)).toBe('held');
  });

  it('holds other chunks that fail during the reload, and nothing else', async () => {
    const storage = memoryStorage();
    const reload = vi.fn();
    const second = failure();

    handleStaleChunk(failure(), reload, () => storage);
    handleStaleChunk(second, reload, () => storage);

    expect(reload).toHaveBeenCalledOnce();
    expect(await reported(second.payload)).toBe('held');
    expect(await reported(new Error('A real bug'))).toBe(report);
  });

  it('shows and reports the error after all when the page stays', async () => {
    const { payload } = failure();

    handleStaleChunk({ payload }, vi.fn(), () => memoryStorage());

    const late = holdDuringReload(report, payload);
    await vi.runAllTimersAsync();

    expect(covered()).toBeUndefined();
    expect(await late).toBe(report);
    expect(await reported(payload)).toBe(report);
  });

  it('lets the error through when this session already reloaded', async () => {
    const storage = memoryStorage();
    const reload = vi.fn();

    handleStaleChunk(failure(), reload, () => storage);
    // The page after the reload.
    vi.runAllTimers();

    const second = failure();
    handleStaleChunk(second, reload, () => storage);

    expect(reload).toHaveBeenCalledOnce();
    expect(covered()).toBeUndefined();
    expect(await reported(second.payload)).toBe(report);
  });

  it('does not reload while offline, and keeps the one reload for later', async () => {
    const storage = memoryStorage();
    const reload = vi.fn();
    const offline = failure();

    handleStaleChunk(
      offline,
      reload,
      () => storage,
      () => false,
    );

    expect(reload).not.toHaveBeenCalled();
    expect(covered()).toBeUndefined();
    expect(await reported(offline.payload)).toBe(report);

    handleStaleChunk(failure(), reload, () => storage);

    expect(reload).toHaveBeenCalledOnce();
  });

  it('does not reload when sessionStorage throws', async () => {
    const { payload } = failure();
    const reload = vi.fn();

    handleStaleChunk({ payload }, reload, () => {
      throw new Error('blocked');
    });

    expect(reload).not.toHaveBeenCalled();
    expect(await reported(payload)).toBe(report);
  });
});

describe('forgetBootRetry', () => {
  it('lets the next page load that fails try once more', () => {
    const storage = memoryStorage();
    storage.setItem('atomic.bootRetryAt', String(Date.now()));

    forgetBootRetry(() => storage);

    expect(storage.getItem('atomic.bootRetryAt')).toBeNull();
  });

  it('does nothing without storage', () => {
    expect(() =>
      forgetBootRetry(() => {
        throw new Error('blocked');
      }),
    ).not.toThrow();
  });
});
