import { act, renderHook, waitFor } from '@testing-library/react';
import {
  Store,
  collections,
  commits,
  core,
  type ClientDbWorker,
} from '@tomic/lib';
import { LoroDoc } from 'loro-crdt';
import { createElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { StoreContext } from './hooks.js';
import { useCollection } from './useCollection.js';
import { useChildren } from './useChildren.js';

// jsdom has no web server from which to fetch the browser's WASM.
vi.mock('loro-crdt/web', () => import('loro-crdt/nodejs'));

const PRIVATE_DRIVE = 'did:ad:private-drive';
const query = {
  property: 'https://atomicdata.dev/properties/isA',
  value: 'https://atomicdata.dev/classes/Notification',
};

/** The Loro history the server sends along with a nested member. */
function childHistory(name: string, parent: string): string {
  const doc = new LoroDoc();
  doc.getMap('properties').set(core.properties.name, name);
  doc.getMap('properties').set(core.properties.parent, parent);
  doc.commit();

  return btoa(String.fromCharCode(...doc.export({ mode: 'snapshot' })));
}

describe('useCollection', () => {
  it('clears the drive listing and reloads the same query on a new server', async () => {
    const local = 'https://local.example.com';
    const hosted = 'https://node.example.com';
    const drive = 'atomic:work';
    const store = new Store({
      serverUrl: local,
      connect: false,
      requireOnlineWrites: true,
    });
    store.setServerConnected(true);
    const requests: URL[] = [];
    let resume!: () => void;
    const pending = new Promise<void>(resolve => {
      resume = resolve;
    });
    store.injectFetch(async input => {
      const url = new URL(String(input));
      requests.push(url);
      if (url.origin === hosted) await pending;
      const child = url.origin === hosted ? 'atomic:cloud' : 'atomic:local';

      return Response.json([
        {
          '@id': child,
          [core.properties.name]: child,
          [core.properties.parent]: drive,
          [commits.properties.loroUpdate]: childHistory(child, drive),
        },
        {
          '@id': url.href,
          [collections.properties.members]: [child],
          [collections.properties.totalMembers]: 1,
        },
      ]);
    });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(StoreContext.Provider, { value: store }, children);

    const { result } = renderHook(() => useChildren(drive, { drive }), {
      wrapper,
    });
    await waitFor(() => {
      expect(result.current.subjects).toEqual(['atomic:local']);
      expect(result.current.loading).toBe(false);
    });
    act(() => {
      store.setServerUrl(hosted, { connect: false });
      store.setServerConnected(true);
    });
    expect(result.current.loading).toBe(true);
    expect(result.current.subjects).toEqual([]);
    resume();
    await waitFor(() => {
      expect(result.current.subjects).toEqual(['atomic:cloud']);
      expect(result.current.loading).toBe(false);
    });
    expect(requests.map(url => url.origin)).toEqual([local, hosted]);
    expect(
      requests.every(url => url.searchParams.get('include_nested') === 'true'),
    ).toBe(true);
  });

  it('preserves explicit server overrides and HTTP parent authorities', async () => {
    const store = new Store({
      serverUrl: 'https://local.example.com',
      connect: false,
    });
    const parent = 'https://remote.example.com/drive';
    const override = 'https://replica.example.com';
    const origins: string[] = [];
    store.injectFetch(async input => {
      const url = new URL(String(input));
      origins.push(url.origin);

      return Response.json({
        '@id': url.href,
        [collections.properties.members]: [],
        [collections.properties.totalMembers]: 0,
      });
    });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(StoreContext.Provider, { value: store }, children);
    const filter = { property: core.properties.parent, value: parent };
    const { result } = renderHook(
      () => [
        useCollection(filter),
        useCollection(filter, { server: override }),
      ],
      { wrapper },
    );
    await waitFor(() => expect(result.current.every(c => c.ready)).toBe(true));
    act(() =>
      store.setServerUrl('https://new.example.com', { connect: false }),
    );
    await waitFor(() => expect(result.current.every(c => c.ready)).toBe(true));
    expect(origins.filter(origin => origin === override)).toHaveLength(1);
    expect(new Set(origins)).toEqual(
      new Set([new URL(parent).origin, override]),
    );
  });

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
});
