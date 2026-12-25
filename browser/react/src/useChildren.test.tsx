import { act, renderHook, waitFor } from '@testing-library/react';
import { core, dataBrowser, Resource, Store } from '@tomic/lib';
import { createElement, useEffect, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StoreContext } from './hooks.js';
import { useChildren } from './useChildren.js';

/**
 * A stand-in for the collection of one parent. While `stale`, reads come back
 * with undefined slots (members the page does not hold yet) until `refresh()`.
 */
class FakeCollection {
  public refreshed = false;
  public stale = false;
  public emptyUntilRefresh = false;
  public pageSizes = new Set<number | undefined>();

  public constructor(
    public readonly value: string,
    private readonly children: string[],
    public readonly drive?: string,
  ) {}

  public get totalMembers() {
    return this.emptyUntilRefresh ? 0 : this.children.length;
  }

  public waitForReady = async () => {};

  public refresh = async () => {
    this.refreshed = true;
    this.stale = false;
    this.emptyUntilRefresh = false;
  };

  public getMemberWithIndex = async (i: number) =>
    this.stale ? undefined : this.children[i];
}

const collections = new Map<string, FakeCollection>();
// What `useCollection` hands out for a parent. Like the real one it can keep
// showing the previous parent's collection until the new one is ready.
let lagging: { for: string; showing: string } | undefined;

vi.mock('./useCollection.js', () => ({
  useCollection: (
    { value, drive }: { value?: string; drive?: string },
    { pageSize }: { pageSize?: number },
  ) => {
    const parent = value ?? '';
    const shown = lagging?.for === parent ? lagging.showing : parent;

    const collection =
      collections.get(shown) ?? new FakeCollection(parent, [], drive);
    collection.pageSizes.add(pageSize);

    return {
      collection,
      ready: shown === parent && collection.drive === drive,
    };
  },
}));

const notified: Error[] = [];

const store = {
  getServerUrl: () => 'https://example.com',
  getDrive: () => undefined,
  getAgent: () => undefined,
  on: () => () => {},
  isDestroyed: () => false,
  hasCompletedDriveSyncFor: () => false,
  isUnhostedDrive: () => false,
  notifyError: (e: Error) => notified.push(e),
  getResource: async () => ({
    get: () => undefined,
    getCreatedAt: () => 0,
  }),
} as unknown as Store;

const wrapper = ({ children }: { children: ReactNode }) =>
  createElement(StoreContext.Provider, { value: store }, children);

const A = 'https://example.com/A';
const B = 'https://example.com/B';
const aChildren = [
  'https://example.com/a1',
  'https://example.com/a2',
  'https://example.com/a3',
];
const bChildren = ['https://example.com/b1'];

describe('useChildren across parents', () => {
  beforeEach(() => {
    lagging = undefined;
    collections.clear();
    collections.set(A, new FakeCollection(A, aChildren));
    collections.set(B, new FakeCollection(B, bChildren));
  });

  it('recovers A children after A -> B -> A when the first read of A has undefined slots', async () => {
    const { result, rerender } = renderHook(
      ({ parent }: { parent: string }) => useChildren(parent, { limit: 10 }),
      { wrapper, initialProps: { parent: A } },
    );
    await waitFor(() => expect(result.current.subjects).toEqual(aChildren));

    rerender({ parent: B });
    await waitFor(() => expect(result.current.subjects).toEqual(bChildren));

    // Back on A, its cached page is older than the member count.
    collections.get(A)!.stale = true;
    rerender({ parent: A });

    await waitFor(() => expect(result.current.subjects).toEqual(aChildren));
    expect(collections.get(A)!.refreshed).toBe(true);
  });

  it('does not show the previous parent children while the new parent loads', async () => {
    const seen: string[][] = [];
    const { result, rerender } = renderHook(
      ({ parent }: { parent: string }) => {
        const r = useChildren(parent, { limit: 10 });
        // Committed renders only: React throws away a render that set state.
        useEffect(() => {
          seen.push([parent, ...r.subjects]);
        });

        return r;
      },
      { wrapper, initialProps: { parent: A } },
    );
    await waitFor(() => expect(result.current.subjects).toEqual(aChildren));

    // B's collection is not ready: the hook still gets A's.
    lagging = { for: B, showing: A };
    seen.length = 0;
    rerender({ parent: B });
    await new Promise(resolve => setTimeout(resolve, 50));

    for (const [parent, ...subjects] of seen) {
      if (parent === B) {
        expect(subjects).toEqual([]);
      }
    }

    lagging = undefined;
    rerender({ parent: B });
    await waitFor(() => expect(result.current.subjects).toEqual(bChildren));
  });

  it('waits for the displayed drive when cached children have the same parent but a different drive', async () => {
    const personalDrive = 'atomic:personal-drive';
    const restoredDrive = 'atomic:restored-drive';
    const seen: string[][] = [];
    collections.set(A, new FakeCollection(A, aChildren, personalDrive));

    const { result, rerender } = renderHook(
      ({ drive }: { drive: string }) => {
        const children = useChildren(A, { drive });

        useEffect(() => {
          seen.push(children.subjects);
        });

        return children;
      },
      { wrapper, initialProps: { drive: personalDrive } },
    );
    await waitFor(() => expect(result.current.subjects).toEqual(aChildren));

    seen.length = 0;
    rerender({ drive: restoredDrive });
    expect(result.current.loading).toBe(true);
    expect(seen).toEqual([[]]);

    collections.set(A, new FakeCollection(A, bChildren, restoredDrive));
    rerender({ drive: restoredDrive });
    await waitFor(() => expect(result.current.subjects).toEqual(bChildren));
  });

  it('does not count repeated updates beyond the read limit as new children', async () => {
    const live = new Store({
      serverUrl: 'https://example.com',
      connect: false,
    });
    const resources = aChildren.map(subject => {
      const child = new Resource(subject);
      child.applyHydratedValues([[core.properties.parent, A]]);
      live.addResource(child);

      return child;
    });
    const { result } = renderHook(() => useChildren(A, { limit: 2 }), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(StoreContext.Provider, { value: live }, children),
    });
    await waitFor(() =>
      expect(result.current.subjects).toEqual(aChildren.slice(0, 2)),
    );
    expect(result.current.total).toBe(3);

    // Another view hydrates and then updates the child already in the total.
    act(() => {
      live.addResource(resources[2], { skipCommitCompare: true });
      live.addResource(resources[2], { skipCommitCompare: true });
    });
    expect(result.current.total).toBe(3);
    expect(result.current.subjects).toEqual(aChildren.slice(0, 2));
  });

  it('keeps the collection page size fixed when reading more children', async () => {
    const children = Array.from({ length: 101 }, (_, i) => `${A}/${i}`);
    const collection = new FakeCollection(A, children);
    collections.set(A, collection);
    const { result, rerender } = renderHook(
      ({ limit }) => useChildren(A, { limit, pageSize: 50 }),
      { wrapper, initialProps: { limit: 50 } },
    );
    await waitFor(() =>
      expect(result.current.subjects).toEqual(children.slice(0, 50)),
    );
    expect(result.current.hasMore).toBe(true);

    rerender({ limit: 100 });
    await waitFor(() =>
      expect(result.current.subjects).toEqual(children.slice(0, 100)),
    );
    expect(result.current.hasMore).toBe(true);

    rerender({ limit: 150 });
    await waitFor(() => expect(result.current.subjects).toEqual(children));
    expect(result.current.hasMore).toBe(false);
    expect(result.current.total).toBe(101);
    expect(collection.pageSizes).toEqual(new Set([50]));
  });

  it('re-reads a first answer that was empty before the index had the children', async () => {
    const stale = new FakeCollection(A, aChildren);
    stale.emptyUntilRefresh = true;
    collections.set(A, stale);

    const { result } = renderHook(() => useChildren(A, { limit: 10 }), {
      wrapper,
    });
    await waitFor(() => expect(result.current.subjects).toEqual(aChildren));
    expect(stale.refreshed).toBe(true);
  });

  it('trusts an empty first read in a drive that had synced before the query', async () => {
    const live = new Store({
      connect: false,
      serverUrl: 'https://example.com',
    });
    live.setDrive('atomic:mine');
    live.finishDriveSync('atomic:mine', 0, Date.now());
    const empty = new FakeCollection(A, []);
    collections.set(A, empty);
    renderHook(() => useChildren(A), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(StoreContext.Provider, { value: live }, children),
    });
    await act(async () => {});
    expect(empty.refreshed).toBe(false);
  });

  it('resorts changed keys without reading siblings for each update', async () => {
    const live = new Store({
      connect: false,
      serverUrl: 'https://example.com',
    });
    const rows = Array.from({ length: 51 }, (_, i) => {
      const r = new Resource(`${A}/${i}`);
      r.applyHydratedValues([
        [core.properties.parent, A],
        [dataBrowser.properties.sortOrder, i],
      ]);
      live.addResource(r);

      return r;
    });
    const ids = rows.map(r => r.subject);
    collections.set(A, new FakeCollection(A, ids));
    const { result } = renderHook(() => useChildren(A), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(StoreContext.Provider, { value: live }, children),
    });
    await waitFor(() => expect(result.current.subjects).toEqual(ids));
    const reads = vi.spyOn(live, 'getResource');
    await act(async () => {
      for (const [i, r] of rows.entries()) {
        r.applyHydratedValues([
          [core.properties.parent, A],
          [dataBrowser.properties.sortOrder, -i],
        ]);
        live.notifyResourceUpdated(r);
      }
    });
    expect(result.current.subjects).toEqual([...ids].reverse());
    expect(reads).not.toHaveBeenCalled();
  });

  it('reports a failing read instead of staying silently empty', async () => {
    const broken = new FakeCollection(A, aChildren);

    broken.waitForReady = async () => {
      throw new Error('query failed');
    };

    collections.set(A, broken);
    notified.length = 0;

    renderHook(() => useChildren(A, { limit: 10 }), { wrapper });
    await waitFor(() => expect(notified[0]?.message).toBe('query failed'));
  });
});
