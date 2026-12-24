// @vitest-environment jsdom
// @wc-ignore-file
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import {
  type ClientDbWorker,
  core,
  server,
  Store,
  StoreContext,
} from '@tomic/react';
import { createElement, type ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { useExternalApps } from './useExternalApps';

// React work left after the test runs without a window and fails the suite.
afterEach(cleanup);

it('does no reads for a closed menu and clears the previous apps while switching drives', async () => {
  const store = new Store({ connect: false, serverUrl: 'https://example.com' });
  let resume = () => {};
  const pause = new Promise<void>(resolve => {
    resume = resolve;
  });
  const query = vi.fn(async ({ drive }: { drive: string }) => {
    if (drive === 'atomic:b') await pause;
    const id = drive + '-app';

    return {
      subjects: [id],
      count: 1,
      resources: [
        JSON.stringify({
          '@id': id,
          [core.properties.name]: drive,
          [core.properties.isA]: [server.classes.externalApp],
        }),
      ],
    };
  });
  store.setClientDb({
    isReady: true,
    waitForReady: async () => true,
    query,
  } as unknown as ClientDbWorker);
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(StoreContext.Provider, { value: store }, children);
  const { result, rerender } = renderHook(
    (drive?: string) => useExternalApps(drive),
    { wrapper, initialProps: undefined as string | undefined },
  );
  await act(async () => {});
  expect(query).not.toHaveBeenCalled();
  rerender('atomic:a');
  await waitFor(() => expect(result.current[0]?.subject).toBe('atomic:a-app'));
  expect(query).toHaveBeenCalledOnce();
  rerender('atomic:b');
  expect(result.current).toEqual([]);
  resume();
  await waitFor(() => expect(result.current[0]?.subject).toBe('atomic:b-app'));
  expect(query).toHaveBeenCalledTimes(2);
  rerender(undefined);
  expect(result.current).toEqual([]);
});
