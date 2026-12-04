// @vitest-environment jsdom
// @wc-ignore-file
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { RequestCancelledError } from '@tomic/react';
import { EncryptionKeyPublisher } from './EncryptionKeyPublisher';

const state = vi.hoisted(() => ({
  agent: { subject: 'atomic:agent:owner' } as { subject: string } | undefined,
  publish: vi.fn(),
  hydrated: vi.fn(async () => {}),
  pending: false,
  kind: 'idle' as 'idle' | 'queued',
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
const saveListeners = new Set<() => void>();
const eventListeners = new Map<string, Set<() => void>>();
const resources = new Map<string, { subject: string }>();
const store = {
  resources,
  getAgent: () => state.agent,
  isLocalOnlySubject: () => false,
  serverConnected: true,
  getServerUrl: () => 'https://example.com',
  getClientDb: () => undefined,
  getResource: async (subject: string) => {
    const resource = resources.get(subject) ?? { subject };
    resources.set(subject, resource);

    return resource;
  },
  subscribe: (_subject: string, callback: () => void) => {
    saveListeners.add(callback);

    return () => saveListeners.delete(callback);
  },
  getSaveState: () => ({ kind: state.kind, scheduledCount: 0 }),
  getSaveAcceptance: () => undefined,
  subscribeSaveState: (_resource: unknown, callback: () => void) => {
    saveListeners.add(callback);

    return () => saveListeners.delete(callback);
  },
  on: (event: string, callback: () => void) => {
    const group = eventListeners.get(event) ?? new Set();
    group.add(callback);
    eventListeners.set(event, group);

    return () => group.delete(callback);
  },
  outbox: {
    hydrated: true,
    whenHydrated: () => state.hydrated(),
    getEntry: () => (state.pending ? {} : undefined),
  },
};

beforeEach(() => {
  vi.useFakeTimers();
  state.agent = { subject: 'atomic:agent:owner' };
  state.pending = false;
  state.kind = 'idle';
  saveListeners.clear();
  eventListeners.clear();
  resources.clear();
  state.publish.mockReset().mockResolvedValue('key');
  state.hydrated.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

it('retries a still-current cancelled publication after queue readiness', async () => {
  const accepted = Promise.withResolvers<string>();
  state.publish
    .mockImplementationOnce(async () => {
      state.pending = true;
      state.kind = 'queued';
      throw new RequestCancelledError('Save queue changed during delivery');
    })
    .mockImplementationOnce(() => accepted.promise);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  render(<EncryptionKeyPublisher />);
  await tick(2000);
  await tick(1000);
  expect(state.publish).toHaveBeenCalledTimes(1);
  state.pending = false;
  state.kind = 'idle';
  for (const listener of [...saveListeners]) listener();
  await tick(0);
  expect(state.publish).toHaveBeenCalledTimes(2);
  expect(warn).not.toHaveBeenCalled();
  accepted.resolve('key');
  await tick(1000);
  expect(state.publish).toHaveBeenCalledTimes(2);
});

it('does not warn or retry a publication superseded by another identity', async () => {
  const old = Promise.withResolvers<string>();
  state.publish.mockImplementationOnce(() => old.promise);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const view = render(<EncryptionKeyPublisher />);
  await tick(2000);
  state.agent = { subject: 'atomic:agent:other' };
  view.rerender(<EncryptionKeyPublisher />);
  old.reject(new RequestCancelledError('Save queue changed during delivery'));
  await tick(0);
  expect(warn).not.toHaveBeenCalled();
  await tick(2000);
  expect(state.publish).toHaveBeenCalledTimes(2);
  expect(state.publish.mock.calls[1][1].subject).toBe('atomic:agent:other');
});

it('waits for the durable queue before publishing and cancels that continuation on unmount', async () => {
  const ready = Promise.withResolvers<void>();
  state.hydrated.mockReturnValueOnce(ready.promise);
  const view = render(<EncryptionKeyPublisher />);
  await tick(2000);
  expect(state.publish).not.toHaveBeenCalled();
  view.unmount();
  ready.resolve();
  await tick(0);
  expect(state.publish).not.toHaveBeenCalled();
});

it('keeps genuine publication failures visible', async () => {
  const error = new Error('disk full');
  state.publish.mockRejectedValueOnce(error);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  render(<EncryptionKeyPublisher />);
  await tick(2000);
  expect(warn).toHaveBeenCalledExactlyOnceWith(
    'Could not publish the encryption key:',
    error,
  );
});

it('reports an unproven current cancellation without looping explicit saves', async () => {
  const error = new RequestCancelledError('Save queue changed during delivery');
  state.publish.mockRejectedValue(error);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  render(<EncryptionKeyPublisher />);
  await tick(20_000);
  expect(state.publish).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledExactlyOnceWith(
    'Could not publish the encryption key:',
    error,
  );
});
