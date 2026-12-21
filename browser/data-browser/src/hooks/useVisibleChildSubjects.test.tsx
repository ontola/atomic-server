// @vitest-environment jsdom
// @wc-ignore-file
import { renderHook, waitFor } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { core, dataBrowser, Resource, server, Store } from '@tomic/lib';
import { StoreContext } from '@tomic/react';
import { expect, it, vi } from 'vitest';
import { useVisibleChildSubjects } from './useVisibleDriveChildren';

vi.mock('loro-crdt/web', () => import('loro-crdt/nodejs'));

const add = (store: Store, subject: string, values: [string, unknown][]) => {
  const resource = new Resource(subject);
  resource.applyHydratedValues(
    values as Parameters<Resource['applyHydratedValues']>[0],
  );
  store.addResource(resource);
};

it('hides an installed plugin: its Installation, Release and package zip', async () => {
  const store = new Store({
    serverUrl: 'https://node.example',
    connect: false,
  });
  const zip = 'https://node.example/files/abc';
  add(store, 'https://node.example/installations/1', [
    [core.properties.isA, [server.classes.installation]],
  ]);
  add(store, 'https://node.example/releases/blake3:abc', [
    [core.properties.isA, [server.classes.release]],
    [server.properties.package, zip],
  ]);
  add(store, zip, [[core.properties.isA, [server.classes.file]]]);
  // What the plugin made for the user, such as a connected service, stays.
  add(store, 'https://node.example/github', [
    [core.properties.isA, [dataBrowser.classes.folder]],
  ]);

  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(StoreContext.Provider, { value: store }, children);
  const subjects = [
    'https://node.example/installations/1',
    'https://node.example/releases/blake3:abc',
    zip,
    'https://node.example/github',
  ];
  const { result } = renderHook(() => useVisibleChildSubjects(subjects, {}), {
    wrapper,
  });

  await waitFor(() =>
    expect(result.current).toEqual(['https://node.example/github']),
  );
});
