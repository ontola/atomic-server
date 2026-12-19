// @vitest-environment jsdom
// @wc-ignore-file
import { act, renderHook, waitFor } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import {
  ai,
  collections,
  core,
  dataBrowser,
  Resource,
  Store,
} from '@tomic/lib';
import { StoreContext } from '@tomic/react';
import { expect, it, vi } from 'vitest';
import { useSidebarChildren } from './useSidebarChildren';

vi.mock('loro-crdt/web', () => import('loro-crdt/nodejs'));

it('looks past hidden pages, stops at a visible extra row and resets on drive switch', async () => {
  const store = new Store({
    serverUrl: 'https://node.example',
    connect: false,
  });
  store.setServerConnected(true);
  const hidden = new Set<string>();
  const pages: string[] = [];
  const drives = new Map<string, string[]>();

  for (const drive of ['atomic:A', 'atomic:B', 'atomic:C']) {
    const subjects = Array.from({ length: 160 }, (_, i) => {
      const subject = drive + '-' + i;
      const child = new Resource(subject);
      const chat = drive === 'atomic:B' && i >= 50;
      child.applyHydratedValues([
        [core.properties.parent, drive],
        [
          core.properties.isA,
          [chat ? ai.classes.aiChat : dataBrowser.classes.document],
        ],
      ]);
      store.addResource(child);

      return subject;
    });
    drives.set(drive, subjects);
  }

  store.injectFetch(async input => {
    const url = new URL(String(input));
    const drive = url.searchParams.get('value')!;
    const size = Number(url.searchParams.get('page_size'));
    const page = Number(url.searchParams.get('current_page'));
    pages.push(drive + '/' + page);
    const members = drives.get(drive)!;

    return new Response(
      JSON.stringify({
        '@id': url.href,
        [collections.properties.members]: members.slice(
          page * size,
          (page + 1) * size,
        ),
        [collections.properties.totalMembers]: members.length,
        [collections.properties.currentPage]: page,
      }),
    );
  });

  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(StoreContext.Provider, { value: store }, children);
  const { result, rerender } = renderHook(
    (drive: string) => useSidebarChildren(drive, { hidden }),
    { wrapper, initialProps: 'atomic:A' },
  );
  await waitFor(() => expect(result.current.showMore).toBeDefined());
  expect(result.current.subjects).toHaveLength(50);
  expect(pages).toEqual(['atomic:A/0']);
  act(() => result.current.showMore!());
  await waitFor(() => expect(result.current.subjects).toHaveLength(100));
  expect(pages).toEqual(['atomic:A/0', 'atomic:A/1']);

  rerender('atomic:B');
  await waitFor(() => expect(pages).toContain('atomic:B/3'));
  expect(result.current.showMore).toBeUndefined();
  expect(result.current.subjects).toEqual(drives.get('atomic:B')!.slice(0, 50));

  rerender('atomic:C');
  await waitFor(() => expect(result.current.showMore).toBeDefined());
  expect(result.current.subjects).toEqual(drives.get('atomic:C')!.slice(0, 50));
  expect(pages.at(-1)).toBe('atomic:C/0');
});
