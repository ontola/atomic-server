import { act, renderHook } from '@testing-library/react';
import { Store, StoreEvents } from '@tomic/lib';
import { createElement, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';
import { StoreContext } from './hooks.js';
import { useDrive } from './useDrive.js';
import { useServerURL } from './useServerURL.js';

vi.mock('loro-crdt/web', () => import('loro-crdt/nodejs'));

it('keeps the selected root across remounts without changing the sync drive', () => {
  const store = new Store({
    serverUrl: 'https://local.example',
    connect: false,
  });
  vi.spyOn(store, 'openWebSocket').mockImplementation(() => undefined);
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(StoreContext.Provider, { value: store }, children);
  const render = () =>
    renderHook(
      () => {
        const [drive, setDrive] = useDrive();
        const [server] = useServerURL();

        return { drive, server, setDrive };
      },
      { wrapper },
    );
  const changes = vi.fn();
  const off = store.on(StoreEvents.DriveChanged, changes);
  const first = render();
  act(() => first.result.current.setDrive('atomic:team'));
  act(() => first.result.current.setDrive('https://home.example/'));
  const root = {
    drive: 'https://home.example/',
    server: 'https://home.example',
  };
  expect(first.result.current).toMatchObject(root);
  expect(store.getDrive()).toBe('atomic:team');
  first.unmount();

  const second = render();
  expect(second.result.current).toMatchObject(root);
  expect(changes).toHaveBeenCalledTimes(2);
  act(() => store.setDrive('https://remote.example/work'));
  expect(second.result.current).toMatchObject({
    ...root,
    drive: 'https://remote.example/work',
  });
  act(() => store.setDrive(''));
  expect(second.result.current.drive).toBeUndefined();
  expect(store.getDrive()).toBeUndefined();
  second.unmount();
  off();
});
