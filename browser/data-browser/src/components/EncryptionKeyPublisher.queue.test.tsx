// @vitest-environment jsdom
// @wc-ignore-file
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import {
  RequestCancelledError,
  SaveQueuedError,
  StoreEvents,
  AtomicError,
  ErrorType,
} from '@tomic/react';
import { EncryptionKeyPublisher } from './EncryptionKeyPublisher';

const state = vi.hoisted(() => ({
  agent: { subject: 'atomic:agent:owner' } as { subject: string } | undefined,
  server: 'https://example.com',
  db: undefined as
    | {
        isOpen: boolean;
        supportsDurablePersistence: boolean;
        openState: string;
        initError?: Error;
      }
    | undefined,
  commitError: undefined as Error | undefined,
  connected: true,
  hydrated: true,
  pending: false,
  dirty: false,
  blocked: false,
  error: undefined as string | undefined,
  kind: 'idle' as 'idle' | 'queued' | 'saving' | 'error' | 'dirty',
  acceptance: undefined as { boundary: 'server-accepted' } | undefined,
  publish: vi.fn(),
}));
vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useStore: () => store,
}));
vi.mock('../helpers/AppSettings', () => ({
  useSettings: () => ({ agent: state.agent }),
}));
vi.mock('../helpers/conversations/conversations', () => ({
  ensureEncryptionKey: (...args: unknown[]) => state.publish(...args),
}));
const listeners = new Set<() => void>();
const subscribedProfiles = new Set<unknown>();
const events = new Map<string, Set<(resource?: { subject: string }) => void>>();
const profile = {
  subject: 'atomic:agent:owner',
  hasUnsavedChanges: () => state.dirty,
  get commitError() {
    return state.commitError;
  },
};
const resources = new Map<string, typeof profile>();
const store = {
  resources,
  getAgent: () => state.agent,
  getServerUrl: () => state.server,
  isLocalOnlySubject: () => false,
  get serverConnected() {
    return state.connected;
  },
  get canCommit() {
    return state.connected;
  },
  getClientDb: () => state.db,
  getResource: vi.fn(
    async (subject: string) => resources.get(subject) ?? profile,
  ),
  subscribe: (_subject: string, callback: () => void) => {
    listeners.add(callback);

    return () => listeners.delete(callback);
  },
  getSaveState: () => ({
    kind: state.kind,
    scheduledCount: 0,
    error: state.error,
  }),
  getSaveAcceptance: () => state.acceptance,
  subscribeSaveState: (_resource: unknown, callback: () => void) => {
    listeners.add(callback);
    subscribedProfiles.add(_resource);

    return () => {
      listeners.delete(callback);
      subscribedProfiles.delete(_resource);
    };
  },
  on: (event: string, callback: (resource?: { subject: string }) => void) => {
    const group = events.get(event) ?? new Set();
    group.add(callback);
    events.set(event, group);

    return () => group.delete(callback);
  },
  outbox: {
    get hydrated() {
      return state.hydrated;
    },
    whenHydrated: async () => {},
    hasPending: () => state.pending,
    getEntry: () =>
      state.pending
        ? { blocked: state.blocked, lastAttemptError: state.error }
        : undefined,
  },
};

const emit = (event: string, resource?: { subject: string }) => {
  for (const callback of [...(events.get(event) ?? [])]) callback(resource);
};

const saved = () => {
  for (const callback of [...listeners]) callback();
};

const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

const settle = () => {
  state.pending = false;
  state.dirty = false;
  state.kind = 'idle';
  state.acceptance = { boundary: 'server-accepted' };
  saved();
};

beforeEach(() => {
  vi.useFakeTimers();
  state.agent = { subject: 'atomic:agent:owner' };
  state.server = 'https://example.com';
  state.db = undefined;
  state.commitError = undefined;
  state.connected = true;
  state.hydrated = true;
  state.pending = false;
  state.dirty = false;
  state.blocked = false;
  state.error = undefined;
  state.kind = 'idle';
  state.acceptance = undefined;
  state.publish.mockReset().mockResolvedValue('key');
  listeners.clear();
  subscribedProfiles.clear();
  events.clear();
  resources.clear();
  resources.set(profile.subject, profile);
  store.getResource.mockClear();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('waits for the Store connection even when navigator is online, then resumes once', async () => {
  state.connected = false;
  const ack = Promise.withResolvers<string>();
  state.publish.mockImplementationOnce(() => ack.promise);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  render(<EncryptionKeyPublisher />);
  await tick(10_000);
  expect(state.publish).not.toHaveBeenCalled();
  state.connected = true;
  emit(StoreEvents.ConnectionChanged);
  await tick(0);
  expect(state.publish).toHaveBeenCalledOnce();

  for (let i = 0; i < 10; i++) {
    emit(StoreEvents.SyncStatusChanged);
    saved();
  }

  await tick(10_000);
  expect(state.publish).toHaveBeenCalledOnce();
  ack.resolve('key');
  await tick(0);
  expect(warn).not.toHaveBeenCalled();
});

it('lets the outbox deliver a queued key beyond the old retry window and confirms after acknowledgement', async () => {
  state.publish.mockImplementationOnce(async () => {
    state.pending = true;
    state.dirty = true;
    state.kind = 'queued';
    throw new SaveQueuedError();
  });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  render(<EncryptionKeyPublisher />);
  await tick(12_000);
  expect(state.publish).toHaveBeenCalledOnce();
  expect(warn).not.toHaveBeenCalled();
  settle();

  for (let i = 0; i < 10; i++) {
    emit(StoreEvents.SyncStatusChanged);
    saved();
  }

  await tick(0);
  expect(state.publish).toHaveBeenCalledTimes(2);
  expect(warn).not.toHaveBeenCalled();
});

it('does not re-save a queued key on reconnect while its existing delivery is still pending', async () => {
  state.publish.mockImplementationOnce(async () => {
    state.pending = true;
    state.kind = 'queued';
    throw new SaveQueuedError();
  });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  render(<EncryptionKeyPublisher />);
  await tick(2000);
  state.connected = false;
  emit(StoreEvents.ConnectionChanged);
  await tick(6000);
  state.connected = true;
  emit(StoreEvents.ConnectionChanged);
  await tick(5000);
  expect(state.publish).toHaveBeenCalledOnce();
  settle();
  await tick(0);
  expect(state.publish).toHaveBeenCalledTimes(2);
  expect(warn).not.toHaveBeenCalled();
});

it('cancels observers and pending reconnect work when its owner unmounts', async () => {
  state.connected = false;
  const view = render(<EncryptionKeyPublisher />);
  await tick(2000);
  view.unmount();
  state.connected = true;
  emit(StoreEvents.ConnectionChanged);
  saved();
  await tick(1000);
  expect(state.publish).not.toHaveBeenCalled();
  expect(listeners.size).toBe(0);
  expect([...events.values()].every(group => group.size === 0)).toBe(true);
});

it('reports a real blocked delivery once instead of treating it as ordinary queued work', async () => {
  state.publish.mockImplementationOnce(async () => {
    state.pending = true;
    state.kind = 'queued';
    throw new SaveQueuedError();
  });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  render(<EncryptionKeyPublisher />);
  await tick(2000);
  state.blocked = true;
  state.kind = 'error';
  state.error = 'Unauthorized key publication';
  saved();
  await tick(0);
  expect(warn).toHaveBeenCalledOnce();
  expect(warn.mock.calls[0][1]).toMatchObject({
    message: 'Unauthorized key publication',
  });
  for (let i = 0; i < 10; i++) saved();
  await tick(10_000);
  expect(state.publish).toHaveBeenCalledOnce();
  expect(warn).toHaveBeenCalledOnce();
});

it('keeps an unproven current cancellation visible instead of assuming it was queued', async () => {
  const error = new RequestCancelledError(
    'unexpected cancellation without a queue',
  );
  state.publish.mockRejectedValue(error);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  render(<EncryptionKeyPublisher />);
  await tick(10_000);
  expect(state.publish).toHaveBeenCalledOnce();
  expect(warn).toHaveBeenCalledExactlyOnceWith(
    'Could not publish the encryption key:',
    error,
  );
});

it('resumes a proven queued cancellation even when its old save error is still present', async () => {
  const error = new RequestCancelledError('database changed during delivery');
  state.publish.mockImplementationOnce(async () => {
    state.pending = true;
    state.kind = 'error';
    state.commitError = error;
    state.error = error.message;
    throw error;
  });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  render(<EncryptionKeyPublisher />);
  await tick(12_000);
  expect(state.publish).toHaveBeenCalledOnce();
  expect(warn).not.toHaveBeenCalled();
  settle();
  await tick(0);
  expect(state.publish).toHaveBeenCalledTimes(2);
  expect(warn).not.toHaveBeenCalled();
});

it('keeps a durable queued key recoverable after a transport read fails', async () => {
  state.publish.mockImplementationOnce(async () => {
    state.pending = true;
    state.kind = 'queued';
    throw new AtomicError(
      'connection lost during confirmation',
      ErrorType.Transport,
    );
  });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  render(<EncryptionKeyPublisher />);
  await tick(12_000);
  expect(state.publish).toHaveBeenCalledOnce();
  expect(warn).not.toHaveBeenCalled();
  settle();
  await tick(0);
  expect(state.publish).toHaveBeenCalledTimes(2);
  expect(warn).not.toHaveBeenCalled();
});

it('rebinds the profile when a server switch occurs before the old helper success resumes', async () => {
  const replacement = { ...profile };
  state.publish.mockImplementationOnce(async () => {
    // The helper has finished its old-server proof, but the caller has not
    // resumed from its await yet.
    queueMicrotask(() => {
      state.server = 'https://other.example.com';
      resources.set(profile.subject, replacement);
      emit(StoreEvents.ServerURLChanged);
    });

    return 'old-server-key';
  });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  render(<EncryptionKeyPublisher />);
  await tick(2000);
  await tick(0);
  expect(state.publish).toHaveBeenCalledTimes(2);
  expect(store.getResource).toHaveBeenCalledTimes(2);
  expect(subscribedProfiles.has(replacement)).toBe(true);
  expect(subscribedProfiles.has(profile)).toBe(false);
  expect(warn).not.toHaveBeenCalled();
});

it('refreshes a replaced profile on the same server without retaining the old save subscription', async () => {
  const first = Promise.withResolvers<string>();
  state.publish.mockImplementationOnce(() => first.promise);
  const view = render(<EncryptionKeyPublisher />);
  await tick(2000);
  const replacement = { ...profile };
  resources.set(profile.subject, replacement);
  emit(StoreEvents.ResourceUpdated, { subject: 'did:ad:agent:owner' });
  first.resolve('old-profile-key');
  await tick(0);
  expect(state.publish).toHaveBeenCalledTimes(2);
  expect(subscribedProfiles.has(replacement)).toBe(true);
  expect(subscribedProfiles.has(profile)).toBe(false);
  view.unmount();
  expect(subscribedProfiles.size).toBe(0);
});

it('reports a terminal database failure during publication and can restart for a fresh database', async () => {
  state.db = {
    isOpen: true,
    supportsDurablePersistence: true,
    openState: 'open',
  };
  const first = Promise.withResolvers<string>();
  state.publish.mockImplementationOnce(() => first.promise);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  render(<EncryptionKeyPublisher />);
  await tick(2000);
  const error = new Error('OPFS disk full');
  state.db.isOpen = false;
  state.db.openState = 'unavailable';
  state.db.initError = error;
  emit(StoreEvents.SyncStatusChanged);
  first.reject(new SaveQueuedError());
  await tick(0);
  expect(warn).toHaveBeenCalledExactlyOnceWith(
    'Could not publish the encryption key:',
    error,
  );
  state.db = {
    isOpen: true,
    supportsDurablePersistence: true,
    openState: 'open',
  };
  emit(StoreEvents.SyncStatusChanged);
  await tick(0);
  expect(state.publish).toHaveBeenCalledTimes(2);
  expect(warn).toHaveBeenCalledOnce();
});

it('does not fail a fresh database context with an obsolete in-flight storage error', async () => {
  state.db = {
    isOpen: true,
    supportsDurablePersistence: true,
    openState: 'open',
  };
  const first = Promise.withResolvers<string>();
  state.publish.mockImplementationOnce(() => first.promise);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  render(<EncryptionKeyPublisher />);
  await tick(2000);
  state.db = {
    isOpen: true,
    supportsDurablePersistence: true,
    openState: 'open',
  };
  emit(StoreEvents.SyncStatusChanged);
  first.reject(new Error('old OPFS write failed'));
  await tick(0);
  expect(state.publish).toHaveBeenCalledTimes(2);
  expect(warn).not.toHaveBeenCalled();
});

it('publishes the key after an explicitly repaired pre-existing blocked edit is accepted', async () => {
  state.pending = true;
  state.blocked = true;
  state.kind = 'error';
  state.error = 'Unauthorized name edit';
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  render(<EncryptionKeyPublisher />);
  await tick(2000);
  expect(warn).toHaveBeenCalledOnce();
  expect(state.publish).not.toHaveBeenCalled();
  state.blocked = false;
  state.kind = 'queued';
  state.error = undefined;
  saved();
  await tick(5000);
  expect(state.publish).not.toHaveBeenCalled();
  settle();
  await tick(0);
  expect(state.publish).toHaveBeenCalledOnce();
  expect(warn).toHaveBeenCalledOnce();
  for (let i = 0; i < 10; i++) emit(StoreEvents.SyncStatusChanged);
  await tick(5000);
  expect(state.publish).toHaveBeenCalledOnce();
});
