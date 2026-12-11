import { act, renderHook, waitFor } from '@testing-library/react';
import { collections, core, Store, type ClientDbWorker } from '@tomic/lib';
import { createElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { StoreContext } from './hooks.js';
import { useCollection } from './useCollection.js';

// jsdom cannot fetch the web build's WASM from file://. Use the Node entry.
vi.mock('loro-crdt/web', async () => ({
  ...(await vi.importActual<typeof import('loro-crdt')>('loro-crdt')),
  default: undefined,
}));

const PRIVATE_DRIVE = 'did:ad:private-drive';
const query = {
  property: 'https://atomicdata.dev/properties/isA',
  value: 'https://atomicdata.dev/classes/Notification',
};

describe('useCollection', () => {
  // The private drive is known a moment after the first render (it is derived
  // from the agent key). A list built for "no drive" fell back to whichever
  // drive was open and was never rebuilt, so the Notifications list stayed
  // empty while another drive was open.
  it('queries the new drive when the drive of the query changes', async () => {
    const store = new Store({
      serverUrl: 'https://example.com',
      connect: false,
    });
    store.setClientDb({
      isReady: true,
      waitForReady: async () => true,
      query: async () => ({ subjects: [], resources: [], count: 0 }),
    } as unknown as ClientDbWorker);
    // Offline: no socket to wait for.
    store.waitForServerConnected = async () => false;
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(StoreContext.Provider, { value: store }, children);

    const { result, rerender } = renderHook(
      ({ drive }: { drive?: string }) => useCollection({ ...query, drive }),
      { wrapper, initialProps: { drive: undefined } as { drive?: string } },
    );

    expect(result.current.collection.drive).toBeUndefined();

    rerender({ drive: PRIVATE_DRIVE });

    await waitFor(() =>
      expect(result.current.collection.drive).toBe(PRIVATE_DRIVE),
    );
  });

  it('redraws an empty mounted collection when late socket auth lets it load', async () => {
    const store = new Store({
      serverUrl: 'https://example.com',
      connect: false,
    });
    store.setClientDb({
      isReady: true,
      waitForReady: async () => true,
      query: async () => ({ subjects: [], resources: [], count: 0 }),
      putResourceWithSnapshot: async () => undefined,
    } as unknown as ClientDbWorker);
    const fetch = vi.fn(async (input: string | URL | Request) => {
      return new Response(
        JSON.stringify({
          '@id': String(input),
          [collections.properties.members]: ['did:ad:row'],
          [collections.properties.totalMembers]: 1,
        }),
        { status: 200 },
      );
    });
    store.injectFetch(fetch);
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(StoreContext.Provider, { value: store }, children);

    vi.useFakeTimers();

    try {
      const { result } = renderHook(
        () => {
          const { collection, ready, mapAll } = useCollection({
            drive: PRIVATE_DRIVE,
            property: core.properties.parent,
            value: 'did:ad:table',
          });

          return {
            collection,
            ready,
            visibleRows: mapAll(({ index }) => index),
          };
        },
        { wrapper },
      );
      await act(() => vi.advanceTimersByTimeAsync(3_001));
      const original = result.current.collection;
      expect(result.current.ready).toBe(true);
      expect(result.current.visibleRows).toEqual([]);
      expect(fetch).not.toHaveBeenCalled();

      await act(async () => {
        store.setServerConnected(true);
        await original.waitForReady();
      });
      expect(original.totalMembers).toBe(1);
      expect(result.current.ready).toBe(true);
      expect(result.current.visibleRows).toEqual([0]);
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});
