import { act, renderHook } from '@testing-library/react';
import { core, LoroLoader, Resource, Store } from '@tomic/lib';
import { createElement, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';
import {
  StoreContext,
  useCreatedAt,
  useCreatedBy,
  useResources,
} from './hooks.js';

const inStore = (store: Store) =>
  function Wrapper({ children }: { children: ReactNode }) {
    return createElement(StoreContext.Provider, { value: store }, children);
  };

it('uses the requested keys even when they resolve to the same snapshot', () => {
  const store = new Store({ connect: false, noServer: true });
  const { result, rerender } = renderHook(
    (subjects: string[]) => useResources(subjects, { newResource: true }),
    { wrapper: inStore(store), initialProps: ['did:ad:abc'] },
  );
  const first = result.current;
  rerender(['did:ad:abc']);
  expect(result.current).toBe(first);
  rerender(['atomic:abc']);
  expect([...result.current.keys()]).toEqual(['atomic:abc']);
  expect(result.current.get('atomic:abc')).toBe(first.get('did:ad:abc'));
});

it('reads each changed subject once per burst, including changes between render and subscription', async () => {
  const store = new Store({ connect: false, noServer: true });
  const rows = Array.from({ length: 500 }, (_, i) => {
    const row = new Resource(`atomic:row-${i}`);
    row.applyHydratedValues([[core.properties.name, 'initial']]);
    store.addResource(row);

    return row;
  });
  const originalSubscribe = store.subscribe.bind(store);
  vi.spyOn(store, 'subscribe').mockImplementationOnce((key, cb) => {
    rows[0].applyHydratedValues([[core.properties.name, 'before subscribe']]);
    store.notifyResourceUpdated(rows[0]);

    return originalSubscribe(key, cb);
  });
  const subjects = rows.map(r => r.subject);
  const { result } = renderHook(
    () => {
      const resources = useResources(subjects);

      return { resources, first: resources.get(subjects[0])?.title };
    },
    { wrapper: inStore(store) },
  );
  expect(result.current.first).toBe('before subscribe');
  const first = result.current.resources;
  const reads = vi.spyOn(store, 'getResourceSnapshot');
  await act(async () => {
    for (const row of rows.slice(0, 100)) {
      row.applyHydratedValues([[core.properties.name, 'updated']]);
      store.notifyResourceUpdated(row);
      store.notifyResourceUpdated(row);
    }
  });
  expect(result.current.first).toBe('updated');
  expect(result.current.resources).not.toBe(first);
  expect(reads).toHaveBeenCalledTimes(100);
});

it('reads genesis data when Loro loads and unsubscribes on unmount', () => {
  const store = new Store({ connect: false, noServer: true });
  const row = new Resource('atomic:genesis');
  store.addResource(row);
  const listeners = new Set<() => void>();
  const onReady = vi.spyOn(LoroLoader, 'onReady').mockImplementation(notify => {
    listeners.add(notify);

    return () => listeners.delete(notify);
  });
  const creator = vi.spyOn(row, 'getCreatedBy').mockReturnValue(undefined);
  const time = vi.spyOn(row, 'getCreatedAt').mockReturnValue(undefined);
  const { result, unmount } = renderHook(
    () => [useCreatedBy(row), useCreatedAt(row)],
    { wrapper: inStore(store) },
  );

  try {
    expect(result.current).toEqual([undefined, undefined]);
    creator.mockReturnValue('atomic:agent');
    time.mockReturnValue(1234);
    act(() => listeners.forEach(notify => notify()));
    expect(result.current).toEqual(['atomic:agent', new Date(1234)]);
    creator.mockReturnValue('atomic:corrected');
    act(() => store.notifyResourceUpdated(row));
    expect(result.current[0]).toBe('atomic:corrected');
  } finally {
    unmount();
    onReady.mockRestore();
  }

  expect(listeners.size).toBe(0);
});
