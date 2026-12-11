// @vitest-environment jsdom
// @wc-ignore-file
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import {
  core,
  dataBrowser,
  LoroLoader,
  Store,
  StoreContext,
  type Agent,
} from '@tomic/react';
import {
  readLogEntry,
  rememberPage,
  scopeKey,
} from '@tomic/resource-ui/helpers/chatLog';
import { useChatLogPages } from '../../hooks/useChatLog';
import { useChatMessages } from './ChatRoomView';

const fixture = vi.hoisted(() => ({
  logs: {
    value: 'https://example.com/chat',
    getAllMembers: vi.fn<() => Promise<string[]>>(),
  },
  messages: {
    totalMembers: 0,
    waitForReady: async () => undefined,
  },
}));
vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useCollection: (query: { filters?: { value: string }[] }) => ({
    collection:
      query.filters?.[0]?.value === 'https://atomicdata.dev/classes/ChatLog'
        ? fixture.logs
        : fixture.messages,
    ready: true,
    invalidateCollection: async () => undefined,
  }),
}));

beforeAll(async () => {
  const wasm = await readFile(
    createRequire(import.meta.url).resolve('loro-crdt/web/loro_wasm_bg.wasm'),
  );
  const web = await import('loro-crdt/web');
  await web.default({ module_or_path: wasm });
  await LoroLoader.initializeLoro();
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  fixture.logs.value = 'https://example.com/chat';
  vi.restoreAllMocks();
});

it('shows a locally saved first message while the offline page index is still pending', async () => {
  const store = new Store({ serverUrl: 'https://example.com', connect: false });
  vi.spyOn(store, 'getAgent').mockReturnValue({
    subject: 'https://example.com/agent',
  } as Agent);
  vi.spyOn(store, 'getProperty').mockRejectedValue(new Error('offline'));
  const thread = await store.newResource({
    subject: fixture.logs.value,
    isA: dataBrowser.classes.chatroom,
    noParent: true,
  });
  await thread.set(core.properties.name, 'Offline Chat', false);
  const create = store.newResource.bind(store);
  const saves: ReturnType<typeof vi.spyOn>[] = [];
  vi.spyOn(store, 'newResource').mockImplementation(async options => {
    const page = await create(options);
    // The save acknowledgement is controlled here; entry insertion,
    // page discovery, revision subscriptions and the actual chat reader are real.
    saves.push(vi.spyOn(page, 'save').mockResolvedValue('offline'));

    return page;
  });
  fixture.logs.getAllMembers.mockResolvedValue([]);
  const { result } = renderHook(() => useChatMessages(thread.subject), {
    wrapper: ({ children }) => (
      <StoreContext value={store}>{children}</StoreContext>
    ),
  });
  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current.messages).toEqual([]);

  const index = Promise.withResolvers<string[]>();
  fixture.logs.getAllMembers.mockReturnValue(index.promise);
  await act(async () => {
    await result.current.send('First offline message', {
      parent: thread.subject,
    });
  });
  expect(saves).toHaveLength(1);
  expect(saves[0]).toHaveBeenCalledOnce();
  await waitFor(() => expect(result.current.messages).toHaveLength(1));
  expect(readLogEntry(store, result.current.messages[0])?.entry.t).toBe(
    'First offline message',
  );

  // A stale empty index answer must not erase the locally created page.
  await act(async () => index.resolve([]));
  expect(result.current.messages).toHaveLength(1);
});

it('keeps local pages scoped to their chat when an old index answer arrives late', async () => {
  const store = new Store({ serverUrl: 'https://example.com', connect: false });
  const first = 'https://example.com/first-chat';
  const second = 'https://example.com/second-chat';
  const oldIndex = Promise.withResolvers<string[]>();
  const nextIndex = Promise.withResolvers<string[]>();
  rememberPage(
    store,
    scopeKey(core.properties.parent, first),
    'atomic:first-page',
  );
  fixture.logs.value = first;
  fixture.logs.getAllMembers.mockReturnValue(oldIndex.promise);
  const { result, rerender } = renderHook(
    ({ subject, enabled }) =>
      useChatLogPages(core.properties.parent, subject, undefined, enabled),
    {
      initialProps: { subject: first, enabled: true },
      wrapper: ({ children }) => (
        <StoreContext value={store}>{children}</StoreContext>
      ),
    },
  );
  expect(result.current.pages).toEqual(['atomic:first-page']);
  expect(result.current.ready).toBe(false);

  fixture.logs.value = second;
  fixture.logs.getAllMembers.mockReturnValue(nextIndex.promise);
  rerender({ subject: second, enabled: true });
  expect(result.current.pages).toEqual([]);
  expect(result.current.ready).toBe(false);
  await act(async () => oldIndex.resolve(['atomic:late-old-page']));
  expect(result.current.pages).toEqual([]);
  await act(async () => nextIndex.resolve([]));
  expect(result.current.ready).toBe(true);

  const pending = Promise.withResolvers<string[]>();
  fixture.logs.getAllMembers.mockReturnValue(pending.promise);
  rememberPage(
    store,
    scopeKey(core.properties.parent, second),
    'atomic:second-page',
  );
  act(() => result.current.refresh());
  expect(result.current.pages).toEqual(['atomic:second-page']);
  // Disabling ChatLog discovery for a sealed conversation hides its pages.
  rerender({ subject: second, enabled: false });
  expect(result.current.pages).toEqual([]);
  expect(result.current.ready).toBe(true);
});
