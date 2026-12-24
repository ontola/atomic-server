// @vitest-environment jsdom
import { renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ useCollection: vi.fn() }));

vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useCollection: mocks.useCollection,
}));

import { useInstallations } from './useInstallations';

const fakeCollection = (members: string[]) => ({
  collection: {
    totalMembers: members.length,
    getAllMembers: vi.fn(async () => members),
  },
  ready: true,
});

describe('useInstallations', () => {
  it('does not read member lists until there is a drive and a ready collection', () => {
    const query = fakeCollection(['previous']);
    mocks.useCollection.mockReturnValue(query);
    const { result, rerender } = renderHook(
      (drive: string) => useInstallations(drive),
      { initialProps: '' },
    );
    expect(mocks.useCollection).toHaveBeenCalledWith(
      expect.objectContaining({ value: undefined }),
      { pageSize: 100 },
    );
    mocks.useCollection.mockReturnValue({ ...query, ready: false });
    rerender('drive');
    expect(result.current).toEqual([]);
    expect(query.collection.getAllMembers).not.toHaveBeenCalled();
  });

  it('follows the live collection when an app is installed', async () => {
    mocks.useCollection.mockReturnValue(fakeCollection([]));
    const { result, rerender } = renderHook(() => useInstallations('drive'));

    await waitFor(() => expect(result.current).toEqual([]));

    const members = Array.from({ length: 203 }, (_, i) => 'inst' + i);
    const installed = fakeCollection(members);
    mocks.useCollection.mockReturnValue(installed);
    rerender();

    await waitFor(() => expect(result.current).toEqual(members));
    expect(installed.collection.getAllMembers).toHaveBeenCalledOnce();
  });
});
