import { describe, it, expect } from 'vitest';
import { SaveQueuedError } from './resource.js';
import { StoreEvents } from './store.js';
import { testStore } from './test-store.js';

describe('notifyError', () => {
  it('ignores a queued save but reports a real error', async () => {
    const { store } = await testStore();
    const errors: Error[] = [];
    store.on(StoreEvents.Error, e => {
      errors.push(e);
    });

    expect(() => store.notifyError(new SaveQueuedError())).not.toThrow();
    expect(errors).toEqual([]);

    store.notifyError(new Error('boom'));
    expect(errors.map(e => e.message)).toEqual(['boom']);
  });

  it('does not throw for a queued save without error subscribers', async () => {
    const { store } = await testStore();

    expect(() => store.notifyError(new SaveQueuedError())).not.toThrow();
  });
});
