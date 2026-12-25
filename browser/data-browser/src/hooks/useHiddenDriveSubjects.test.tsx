// @vitest-environment jsdom
// @wc-ignore-file
import { renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { createElement, type ReactNode } from 'react';
import {
  collections,
  contacts,
  core,
  dataBrowser,
  Resource,
  Store,
} from '@tomic/lib';
import { StoreContext } from '@tomic/react';

// The browser build loads its WASM over HTTP. jsdom runs the Node build.
vi.mock('loro-crdt/web', () => import('loro-crdt/nodejs'));

const pointers: Record<string, string> = {};

vi.mock('@tomic/react', async () => {
  const actual =
    await vi.importActual<typeof import('@tomic/react')>('@tomic/react');

  return {
    ...actual,
    useResource: (subject: string) => ({ subject }),
    useString: (_resource: unknown, property: string) => [pointers[property]],
  };
});
vi.mock('./useAppIdentitiesFolder', () => ({
  useAppIdentitiesFolder: () => 'https://drive.test/identities',
}));

import {
  useHiddenDriveSubjects,
  useVisibleDriveChildren,
} from './useVisibleDriveChildren';

describe('useHiddenDriveSubjects', () => {
  it('hides the folder the drive points to for app identities', () => {
    const { result } = renderHook(() => useHiddenDriveSubjects('drive'));

    expect(result.current.has('https://drive.test/identities')).toBe(true);
  });

  it('hides the Contacts table the drive points to', () => {
    pointers[contacts.properties.contactsTable] = 'https://drive.test/people';
    const { result } = renderHook(() => useHiddenDriveSubjects('drive'));

    expect(result.current.has('https://drive.test/people')).toBe(true);
    delete pointers[contacts.properties.contactsTable];
  });

  it('leaves a folder with the same name that is not the pointer visible', () => {
    const { result } = renderHook(() => useHiddenDriveSubjects('drive'));

    // Hiding is by pointer only, never by name.
    expect(result.current.has('https://drive.test/my-app-identities')).toBe(
      false,
    );
  });
});

it('queries children and standard folder counts in the displayed drive before it becomes active', async () => {
  const personal = 'atomic:personal-drive';
  const restored = 'atomic:restored-drive';
  const folder = 'atomic:restored-comments';
  const article = 'atomic:restored-start-here';
  const store = new Store({
    serverUrl: 'https://node.example',
    connect: false,
  });
  vi.spyOn(store, 'getDrive').mockReturnValue(personal);
  store.setServerConnected(true);
  const resource = new Resource(folder);
  resource.applyHydratedValues([
    [core.properties.parent, restored],
    [core.properties.isA, [dataBrowser.classes.folder]],
    [core.properties.name, 'Comments'],
  ]);
  store.addResource(resource);
  const document = new Resource(article);
  document.applyHydratedValues([[core.properties.parent, restored]]);
  store.addResource(document);
  const queries: Array<{ parent: string | null; drive: string | null }> = [];
  store.injectFetch(async input => {
    const url = new URL(String(input));
    const parent = url.searchParams.get('value');
    const drive = url.searchParams.get('drive');
    queries.push({ parent, drive });
    const members =
      parent === restored && drive === restored ? [folder, article] : [];

    return new Response(
      JSON.stringify({
        '@id': url.href,
        [collections.properties.members]: members,
        [collections.properties.totalMembers]: members.length,
      }),
    );
  });
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(StoreContext.Provider, { value: store }, children);
  const { result } = renderHook(() => useVisibleDriveChildren(restored), {
    wrapper,
  });

  await waitFor(() =>
    expect(queries).toContainEqual({ parent: restored, drive: restored }),
  );
  await waitFor(() =>
    expect(queries).toContainEqual({ parent: folder, drive: restored }),
  );
  await waitFor(() => {
    expect(result.current.subjects).toEqual([article]);
  });
  expect(store.getDrive()).toBe(personal);
});
