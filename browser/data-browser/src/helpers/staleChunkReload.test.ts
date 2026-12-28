import { describe, expect, it, vi } from 'vitest';
import { forgetBootRetry, handleStaleChunk } from './staleChunkReload';

function memoryStorage(): Storage {
  const data = new Map<string, string>();

  return {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: key => void data.delete(key),
  } as Storage;
}

describe('handleStaleChunk', () => {
  it('prevents the error and reloads the first time', () => {
    const event = { preventDefault: vi.fn() };
    const reload = vi.fn();

    handleStaleChunk(event, reload, () => memoryStorage());

    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledOnce();
  });

  it('lets the error through when this session already reloaded', () => {
    const storage = memoryStorage();
    const reload = vi.fn();

    handleStaleChunk({ preventDefault: vi.fn() }, reload, () => storage);

    const second = { preventDefault: vi.fn() };

    handleStaleChunk(second, reload, () => storage);

    expect(second.preventDefault).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalledOnce();
  });

  it('does not reload while offline, and keeps the one reload for later', () => {
    const storage = memoryStorage();
    const reload = vi.fn();
    const offline = { preventDefault: vi.fn() };

    handleStaleChunk(
      offline,
      reload,
      () => storage,
      () => false,
    );

    expect(offline.preventDefault).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();

    handleStaleChunk({ preventDefault: vi.fn() }, reload, () => storage);

    expect(reload).toHaveBeenCalledOnce();
  });

  it('does not reload when sessionStorage throws', () => {
    const event = { preventDefault: vi.fn() };
    const reload = vi.fn();

    handleStaleChunk(event, reload, () => {
      throw new Error('blocked');
    });

    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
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
