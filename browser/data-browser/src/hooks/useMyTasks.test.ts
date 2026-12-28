// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { TaskDrivesContext } from '../embed/taskDrives';
import {
  Agent,
  collections,
  core,
  dataBrowser,
  ErrorType,
  JSCryptoProvider,
  Resource,
  Store,
  taskSchema,
} from '@tomic/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useMyTasks, type TaskScope } from './useMyTasks';

const me = 'atomic:me';
const home = 'atomic:home';
const work = 'atomic:work';
let store: Store;

vi.mock('loro-crdt/web', () => import('loro-crdt/nodejs'));
vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useStore: () => store,
}));
vi.mock('../helpers/AppSettings', () => ({
  useSettings: () => ({ drive: home, agent: { subject: me } }),
}));
vi.mock('./useAllDrives', () => ({
  useAllDrives: () => ({
    drives: ['did:ad:home', work],
    loading: false,
    catalogName: (drive: string) => (drive === work ? 'Project' : undefined),
  }),
}));

beforeEach(() => {
  store = new Store({ serverUrl: 'https://example.com', connect: false });
  store.setDrive(home);
  store.setServerConnected(true);
});
afterEach(() => {
  cleanup();
  store.unregisterUnhostedDrive(home);
  store.unregisterUnhostedDrive(work);
});

function update(subject: string, drive: string, assignees = [me]) {
  const resource = new Resource(subject);
  resource.applyHydratedValues([
    ['https://atomicdata.dev/properties/drive', drive],
    [taskSchema.properties.assignees, assignees],
  ]);
  resource.loading = false;
  store.notifyResourceUpdated(resource);
}

it('scopes the desktop query and live changes, then asks each known drive once per agent spelling', async () => {
  const queries: URLSearchParams[] = [];
  store.injectFetch(async input => {
    const url = new URL(String(input));
    queries.push(url.searchParams);
    const drive = url.searchParams.get('drive');
    const subject = drive === home ? 'atomic:first' : 'atomic:second';

    return new Response(
      JSON.stringify({
        '@id': url.href,
        [collections.properties.members]: [subject],
        [collections.properties.totalMembers]: 1,
      }),
    );
  });
  const { result, rerender } = renderHook(
    (scope: TaskScope) => useMyTasks(scope),
    {
      initialProps: 'drive' as TaskScope,
    },
  );

  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current.subjects).toEqual(['atomic:first']);
  expect(queries.map(q => q.get('drive'))).toEqual([home, home]);
  expect(queries.map(q => q.get('value')).sort()).toEqual([me, 'did:ad:me']);

  await act(async () => {
    update('atomic:hidden', work);
    update('atomic:live', 'did:ad:home', ['did:ad:me']);
  });
  expect(result.current.subjects).toEqual(['atomic:first', 'atomic:live']);
  expect(result.current.driveBySubject.get('atomic:live')).toBe(home);
  await act(async () => update('atomic:live', home, []));
  expect(result.current.subjects).toEqual(['atomic:first']);
  expect(result.current.driveBySubject.has('atomic:live')).toBe(false);

  queries.length = 0;
  rerender('all');
  await waitFor(() => expect(result.current.loading).toBe(false));
  expect([...result.current.subjects].sort()).toEqual([
    'atomic:first',
    'atomic:second',
  ]);
  expect(queries.map(q => q.get('drive')).sort()).toEqual([
    home,
    home,
    work,
    work,
  ]);
  await act(async () => update('atomic:foreign', 'atomic:unrelated'));
  expect(result.current.subjects).not.toContain('atomic:foreign');
});

it('shows a task this device still has to send, before the first sync', async () => {
  store.injectFetch(
    async input =>
      new Response(
        JSON.stringify({
          '@id': String(input),
          [collections.properties.members]: ['atomic:sent'],
          [collections.properties.totalMembers]: 1,
        }),
      ),
  );
  // The local database is slow right after a page load.
  const opened = Promise.withResolvers<void>();
  vi.spyOn(store, 'queryLocalDb').mockImplementation(async () => {
    await opened.promise;

    return {
      subjects: ['atomic:sent', 'atomic:waiting'],
      count: 2,
      resources: [],
    };
  });
  const { result } = renderHook(() => useMyTasks('drive'));

  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current.subjects).toEqual(['atomic:sent']);
  await act(async () => opened.resolve());
  await waitFor(() =>
    expect(result.current.subjects).toEqual(['atomic:sent', 'atomic:waiting']),
  );
});

it('does not say there are no tasks before this device has answered', async () => {
  store.injectFetch(
    async input =>
      new Response(
        JSON.stringify({
          '@id': String(input),
          [collections.properties.members]: [],
          [collections.properties.totalMembers]: 0,
        }),
      ),
  );
  vi.spyOn(store, 'fetchResourceFromServer').mockImplementation(
    async subject => new Resource(subject),
  );
  const opened = Promise.withResolvers<void>();
  vi.spyOn(store, 'queryLocalDb').mockImplementation(async () => {
    await opened.promise;

    return { subjects: ['atomic:waiting'], count: 1, resources: [] };
  });
  const { result } = renderHook(() => useMyTasks('drive'));

  await act(async () => new Promise(resolve => setTimeout(resolve, 100)));
  expect(result.current.loading).toBe(true);
  await act(async () => opened.resolve());
  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current.subjects).toEqual(['atomic:waiting']);
});

it('reads the full synced index for this drive, including tasks past 1,000', async () => {
  store.finishDriveSync(home, 1, Date.now());
  const rows = Array.from({ length: 1001 }, (_, i) => `atomic:row${i}`);
  const local = vi
    .spyOn(store, 'queryLocalDb')
    .mockImplementation(async ({ limit }) => ({
      subjects: rows.slice(0, limit),
      count: rows.length,
      resources: [],
    }));
  const { result } = renderHook(() => useMyTasks('drive'));

  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current.subjects).toEqual(rows);
  expect(local.mock.calls.map(([opts]) => opts.drive)).toEqual([home, home]);
});

it('uses the phone index for all its drives before a browser sync, then only the selected one', async () => {
  store = new Store({ serverUrl: 'https://embed.invalid', noServer: true });
  store.setDrive(home);
  const local = vi
    .spyOn(store, 'queryLocalDb')
    .mockImplementation(async ({ drive }) => ({
      subjects: [drive + '-task'],
      count: 1,
      resources: [],
    }));
  const { result, rerender } = renderHook(
    (scope: TaskScope) => useMyTasks(scope),
    {
      initialProps: 'all' as TaskScope,
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(
          TaskDrivesContext.Provider,
          { value: ['did:ad:home', 'atomic:shared'] },
          children,
        ),
    },
  );
  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current.subjects.sort()).toEqual([
    'atomic:home-task',
    'atomic:shared-task',
  ]);
  expect(local).toHaveBeenCalledTimes(4);
  rerender('drive');
  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current.subjects).toEqual(['atomic:home-task']);
});

it('shares overlapping panel and page reads only while they are pending', async () => {
  store.registerUnhostedDrive(home);
  store.registerUnhostedDrive(work);
  const gate = Promise.withResolvers<void>();
  const local = vi
    .spyOn(store, 'queryLocalDb')
    .mockImplementation(async ({ drive }) => {
      await gate.promise;

      return { subjects: [drive + '-task'], count: 1, resources: [] };
    });
  const panel = renderHook(() => useMyTasks('drive'));
  const page = renderHook(() => useMyTasks('all'));
  await waitFor(() => expect(local).toHaveBeenCalledTimes(4));
  gate.resolve();
  await waitFor(() => expect(page.result.current.loading).toBe(false));
  expect(panel.result.current.subjects).toEqual(['atomic:home-task']);
  expect(page.result.current.subjects.sort()).toEqual([
    'atomic:home-task',
    'atomic:work-task',
  ]);
  expect(local.mock.calls.map(([opts]) => opts.drive).sort()).toEqual([
    home,
    home,
    work,
    work,
  ]);
  panel.unmount();
  const reopened = renderHook(() => useMyTasks('drive'));
  await waitFor(() => expect(reopened.result.current.loading).toBe(false));
  expect(local).toHaveBeenCalledTimes(6);
});

it('does not report an empty drive when the desktop connection times out', async () => {
  store.setServerConnected(false);
  vi.spyOn(store, 'waitForServerConnected').mockResolvedValue(false);
  const { result } = renderHook(() => useMyTasks('drive'));

  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current.failed).toBe(true);
});

it('distinguishes a failed assignment query from a successful empty drive', async () => {
  store.injectFetch(async input => {
    const url = new URL(String(input));
    if (url.searchParams.get('drive') === work)
      return new Response('Access denied', { status: 401 });
    if (!url.searchParams.has('drive'))
      return new Response(
        JSON.stringify({ '@id': home, [core.properties.name]: 'Root' }),
      );

    return new Response(
      JSON.stringify({
        '@id': url.href,
        [collections.properties.members]: [],
        [collections.properties.totalMembers]: 0,
      }),
    );
  });
  const { result } = renderHook(() => useMyTasks('all'));
  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current.failures).toMatchObject([
    { drive: work, error: { type: ErrorType.Unauthorized } },
  ]);
});

it('keeps partial results and never sends unhosted task queries to a server', async () => {
  store.registerUnhostedDrive(home);
  store.registerUnhostedDrive(work);
  const remote = vi.spyOn(store, 'fetchResourceFromServer');
  vi.spyOn(store, 'queryLocalDb').mockImplementation(async ({ drive, value }) =>
    drive === work
      ? null
      : {
          subjects: [value === me ? 'atomic:task' : 'did:ad:task'],
          count: 1,
          resources: [],
        },
  );

  const { result } = renderHook(() => useMyTasks('all'));

  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current).toMatchObject({
    subjects: ['atomic:task'],
    loading: false,
    failed: true,
  });
  expect(result.current.failures).toMatchObject([
    { drive: work, error: { type: ErrorType.Transport } },
  ]);
  expect(result.current.catalogName(work)).toBe('Project');
  expect(result.current.driveBySubject.get('atomic:task')).toBe(home);
  expect(remote).not.toHaveBeenCalled();
});

it('retries only failed queries, keeping other assignments and live changes visible', async () => {
  store.registerUnhostedDrive(home);
  store.registerUnhostedDrive(work);
  const error = new Error('Assignment index timed out');
  const gate = Promise.withResolvers<void>();
  const local = vi
    .spyOn(store, 'queryLocalDb')
    .mockImplementation(async ({ drive, value }) => {
      if (drive === work && value === me) throw error;

      return { subjects: [drive + '-task'], count: 1, resources: [] };
    });
  const { result } = renderHook(() => useMyTasks('all'));
  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current.failures[0].error).toBe(error);
  expect(local).toHaveBeenCalledTimes(4);
  local.mockClear().mockImplementation(async () => {
    await gate.promise;

    return { subjects: ['did:ad:recovered'], count: 1, resources: [] };
  });
  await act(async () => {
    result.current.retry();
    result.current.retry();
    update('atomic:live', work);
  });
  expect(local).toHaveBeenCalledTimes(1);
  expect(local).toHaveBeenCalledWith(
    expect.objectContaining({ drive: work, value: me }),
  );
  expect(result.current.loading).toBe(true);
  expect(result.current.subjects).toEqual([
    'atomic:home-task',
    'atomic:work-task',
    'atomic:live',
  ]);
  gate.resolve();
  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current.failures).toEqual([]);
  expect(result.current.failed).toBe(false);
  expect(result.current.driveBySubject.get('atomic:recovered')).toBe(work);
  expect(result.current.subjects).toContain('atomic:live');
});

it('drops diagnostics and an in-flight retry when leaving All drives', async () => {
  store.registerUnhostedDrive(home);
  store.registerUnhostedDrive(work);
  const gate = Promise.withResolvers<void>();
  const local = vi
    .spyOn(store, 'queryLocalDb')
    .mockImplementation(async ({ drive }) =>
      drive === work
        ? null
        : { subjects: ['atomic:here'], count: 1, resources: [] },
    );
  const { result, rerender } = renderHook(
    (scope: TaskScope) => useMyTasks(scope),
    {
      initialProps: 'all' as TaskScope,
    },
  );
  await waitFor(() => expect(result.current.loading).toBe(false));
  const retry = result.current.retry;
  local.mockImplementation(async ({ drive }) => {
    if (drive === work) {
      await gate.promise;
      throw new Error('Late error');
    }

    return { subjects: ['atomic:here'], count: 1, resources: [] };
  });
  await act(async () => retry());
  expect(result.current.loading).toBe(true);
  rerender('drive');
  await waitFor(() => expect(result.current.loading).toBe(false));
  await act(async () => gate.resolve());
  expect(result.current.failures).toEqual([]);
  expect(result.current.subjects).toEqual(['atomic:here']);
  local.mockClear();
  retry();
  expect(local).not.toHaveBeenCalled();
});

it('ignores a late response after switching to this drive', async () => {
  store.registerUnhostedDrive(home);
  store.registerUnhostedDrive(work);
  let release!: () => void;
  const slow = new Promise<void>(resolve => {
    release = resolve;
  });
  vi.spyOn(store, 'queryLocalDb').mockImplementation(async ({ drive }) => {
    if (drive === work) await slow;

    return { subjects: [drive + '-task'], count: 1, resources: [] };
  });
  const { result, rerender } = renderHook(
    (scope: TaskScope) => useMyTasks(scope),
    {
      initialProps: 'all' as TaskScope,
    },
  );

  await waitFor(() =>
    expect(result.current.subjects).toEqual(['atomic:home-task']),
  );
  expect(result.current.loading).toBe(true);
  rerender('drive');
  await waitFor(() => expect(result.current.loading).toBe(false));
  await act(async () => release());
  expect(result.current.subjects).toEqual(['atomic:home-task']);
});

function stored(subject: string, drive: string, assignees = [me]) {
  const resource = new Resource(subject);
  resource.applyHydratedValues([
    ['https://atomicdata.dev/properties/drive', drive],
    [taskSchema.properties.assignees, assignees],
  ]);
  resource.loading = false;
  store.resources.set(store.normalizeSubject(subject), resource);
}

it('reopens with the tasks it already found while it asks again', async () => {
  store.registerUnhostedDrive(home);
  stored('atomic:kept', home);
  stored('atomic:unassigned', home);
  let answer = ['atomic:kept', 'atomic:unassigned'];
  const local = vi
    .spyOn(store, 'queryLocalDb')
    .mockImplementation(async () => ({
      subjects: answer,
      count: answer.length,
      resources: [],
    }));
  const first = renderHook(() => useMyTasks('drive'));
  await waitFor(() => expect(first.result.current.loading).toBe(false));
  first.unmount();

  const gate = Promise.withResolvers<void>();
  answer = ['atomic:kept', 'atomic:new'];
  local.mockClear().mockImplementation(async () => {
    await gate.promise;

    return { subjects: answer, count: answer.length, resources: [] };
  });
  const again = renderHook(() => useMyTasks('drive'));

  // The first render already has them: no skeleton, real counts.
  expect(again.result.current).toMatchObject({
    loading: false,
    subjects: ['atomic:kept', 'atomic:unassigned'],
  });
  expect(again.result.current.driveBySubject.get('atomic:kept')).toBe(home);
  await waitFor(() => expect(local).toHaveBeenCalledTimes(2));

  await act(async () => gate.resolve());
  await waitFor(() =>
    expect(again.result.current.subjects).toEqual([
      'atomic:kept',
      'atomic:new',
    ]),
  );
  expect(again.result.current.loading).toBe(false);
});

it('drops a task that goes to the Trash and takes it back when restored', async () => {
  store.registerUnhostedDrive(home);
  stored('atomic:kept', home);
  vi.spyOn(store, 'queryLocalDb').mockImplementation(async () => ({
    subjects: ['atomic:kept'],
    count: 1,
    resources: [],
  }));
  const { result } = renderHook(() => useMyTasks('drive'));
  await waitFor(() => expect(result.current.subjects).toEqual(['atomic:kept']));

  const trashed = vi.spyOn(store, 'isTrashed').mockReturnValue(true);
  await act(async () => update('atomic:kept', home));
  expect(result.current.subjects).toEqual([]);

  trashed.mockReturnValue(false);
  await act(async () => update('atomic:kept', home));
  expect(result.current.subjects).toEqual(['atomic:kept']);
});

it('keeps a task out that sits deeper in the Trash, also while a parent is loading', async () => {
  const drive = new Resource(home);
  drive.applyHydratedValues([
    [dataBrowser.properties.trashFolder, 'atomic:trash'],
  ]);
  drive.loading = false;
  store.addResource(drive);
  // Folders by subject, with what is above them.
  const above: Record<string, string> = {
    'atomic:binned': 'atomic:trash',
    'atomic:deep': 'atomic:binned',
    'atomic:trash': home,
    'atomic:fine': home,
  };
  const reads: string[] = [];
  const gate = Promise.withResolvers<void>();
  store.injectFetch(async input => {
    const url = new URL(String(input));
    const subject = url.searchParams.get('subject');

    if (!subject)
      return Response.json({
        '@id': url.href,
        [collections.properties.members]: [],
        [collections.properties.totalMembers]: 0,
      });
    if (subject === home) return Response.json({ '@id': home });
    reads.push(subject);
    await gate.promise;

    return above[subject]
      ? Response.json({
          '@id': subject,
          [core.properties.parent]: above[subject],
        })
      : new Response('not found', { status: 404 });
  });
  const { result } = renderHook(() => useMyTasks('drive'));
  await waitFor(() => expect(result.current.loading).toBe(false));

  const touch = (subject: string, parent: string) => {
    const task = new Resource(subject);
    task.applyHydratedValues([
      ['https://atomicdata.dev/properties/drive', home],
      [core.properties.parent, parent],
      [taskSchema.properties.assignees, [me]],
    ]);
    task.loading = false;
    store.addResource(task, { skipCommitCompare: true });
  };

  await act(async () => {
    for (let i = 0; i < 20; i++) touch(`atomic:row${i}`, 'atomic:deep');
    touch('atomic:ok', 'atomic:fine');
    touch('atomic:orphan', 'atomic:unreadable');
  });
  // Nothing says yet whether they are in the Trash.
  expect(result.current.subjects).toEqual([]);

  await act(async () => gate.resolve());
  await waitFor(() =>
    expect([...result.current.subjects].sort()).toEqual([
      'atomic:ok',
      'atomic:orphan',
    ]),
  );
  // Again, now that every parent is here.
  await act(async () => touch('atomic:row0', 'atomic:deep'));
  expect(result.current.subjects).not.toContain('atomic:row0');
  // One read for each parent, however many tasks are in it.
  expect(reads.toSorted()).toEqual([...new Set(reads)].toSorted());
});

it('does not reuse tasks across scopes, or tasks the store no longer holds', async () => {
  store.registerUnhostedDrive(home);
  store.registerUnhostedDrive(work);
  const gate = Promise.withResolvers<void>();
  const local = vi
    .spyOn(store, 'queryLocalDb')
    .mockImplementation(async ({ drive }) => ({
      subjects: [drive + '-task'],
      count: 1,
      resources: [],
    }));
  const first = renderHook(() => useMyTasks('drive'));
  await waitFor(() => expect(first.result.current.loading).toBe(false));
  expect(first.result.current.subjects).toEqual(['atomic:home-task']);
  first.unmount();

  local.mockImplementation(async () => {
    await gate.promise;

    return { subjects: [], count: 0, resources: [] };
  });
  // Never loaded into the store, so there is nothing to show yet.
  const again = renderHook(() => useMyTasks('drive'));
  expect(again.result.current).toMatchObject({ loading: true, subjects: [] });
  const all = renderHook(() => useMyTasks('all'));
  expect(all.result.current).toMatchObject({ loading: true, subjects: [] });
  await act(async () => gate.resolve());
});

const cloud = 'https://cloud.example';
const ROOT_MISSING = 'DID Resource atomic:home not found locally';

/** Answers queries with `tasks` per drive, and roots with `roots`. */
function serve(
  tasks: () => Partial<Record<string, string[]>>,
  roots: () => string[],
) {
  const requests: { url: URL; signed: boolean }[] = [];
  store.injectFetch(async (input, init) => {
    const url = new URL(String(input));
    requests.push({
      url,
      signed: 'x-atomic-signature' in (init?.headers ?? {}),
    });
    const drive = url.searchParams.get('drive');

    if (drive) {
      const members = tasks()[drive] ?? [];

      return new Response(
        JSON.stringify({
          '@id': url.href,
          [collections.properties.members]: members,
          [collections.properties.totalMembers]: members.length,
        }),
      );
    }

    const subject = url.searchParams.get('subject')!;

    return roots().includes(subject)
      ? new Response(
          JSON.stringify({ '@id': subject, [core.properties.name]: 'Root' }),
        )
      : new Response(ROOT_MISSING, { status: 404 });
  });

  return {
    queries: () => requests.filter(r => r.url.searchParams.has('drive')),
    roots: () => requests.filter(r => !r.url.searchParams.has('drive')),
  };
}

it('asks the server that keeps a drive, signed for that server', async () => {
  const keys = await Agent.generateKeyPair();
  store.setAgent(
    new Agent(
      new JSCryptoProvider(keys.privateKey),
      `did:ad:agent:${keys.publicKey}`,
    ),
  );
  store.setDriveServer(work, cloud);
  const requests = serve(
    () => ({ [home]: ['atomic:first'], [work]: ['atomic:second'] }),
    () => [home, work],
  );
  const { result } = renderHook(() => useMyTasks('all'));

  await waitFor(() => expect(result.current.loading).toBe(false));
  expect([...result.current.subjects].sort()).toEqual([
    'atomic:first',
    'atomic:second',
  ]);
  expect(result.current.failures).toEqual([]);
  const own = requests
    .queries()
    .filter(r => r.url.searchParams.get('drive') === work);
  expect(own.map(r => [r.url.origin, r.signed])).toEqual([
    [cloud, true],
    [cloud, true],
  ]);
  // One by one the rows would be asked from the connected server.
  expect(own[0].url.searchParams.get('include_nested')).toBe('true');
});

it('tells an empty drive on another server from one that server does not hold', async () => {
  store.setDriveServer(work, cloud);
  let roots = [home, work];
  const requests = serve(
    () => ({}),
    () => roots,
  );
  const empty = renderHook(() => useMyTasks('all'));
  await waitFor(() => expect(empty.result.current.loading).toBe(false));
  expect(empty.result.current.failures).toEqual([]);
  expect(
    requests
      .roots()
      .filter(r => r.url.searchParams.get('subject') === work)
      .map(r => r.url.origin),
  ).toEqual([cloud]);
  empty.unmount();

  roots = [home];
  store.evictResource(work);
  const missing = renderHook(() => useMyTasks('all'));
  await waitFor(() =>
    expect(missing.result.current.failures).toMatchObject([{ drive: work }]),
  );
});

it('reports a drive whose own server is unreachable, unless this device holds tasks of it', async () => {
  store.setDriveServer(work, cloud);
  store.injectFetch(async input => {
    const url = new URL(String(input));
    if (url.origin === cloud) throw new TypeError('Failed to fetch');

    return new Response(
      JSON.stringify({
        '@id': url.href,
        [collections.properties.members]: ['atomic:first'],
        [collections.properties.totalMembers]: 1,
      }),
    );
  });
  const { result, unmount } = renderHook(() => useMyTasks('all'));
  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current.subjects).toEqual(['atomic:first']);
  expect(result.current.failures).toMatchObject([
    { drive: work, error: { type: ErrorType.Transport } },
  ]);
  unmount();

  vi.spyOn(store, 'queryLocalDb').mockImplementation(async ({ drive }) =>
    drive === work
      ? { subjects: ['atomic:kept'], count: 1, resources: [] }
      : null,
  );
  const offline = renderHook(() => useMyTasks('all'));
  await waitFor(() => expect(offline.result.current.loading).toBe(false));
  expect([...offline.result.current.subjects].sort()).toEqual([
    'atomic:first',
    'atomic:kept',
  ]);
  expect(offline.result.current.failures).toEqual([]);
});

it('reports a drive the connected server does not hold, and not an empty one it does', async () => {
  let roots: string[] = [];
  const requests = serve(
    () => ({}),
    () => roots,
  );
  const missing = renderHook(() => useMyTasks('drive'));
  await waitFor(() => expect(missing.result.current.loading).toBe(false));
  expect(missing.result.current.subjects).toEqual([]);
  expect(missing.result.current.failures).toMatchObject([
    { drive: home, error: { message: ROOT_MISSING } },
  ]);

  // The error in the store is not proof: a retry asks again.
  roots = [home];
  await act(async () => missing.result.current.retry());
  await waitFor(() => expect(missing.result.current.failures).toEqual([]));
  expect(missing.result.current.loading).toBe(false);
  missing.unmount();

  const before = requests.roots().length;
  const empty = renderHook(() => useMyTasks('drive'));
  await waitFor(() => expect(empty.result.current.loading).toBe(false));
  expect(empty.result.current).toMatchObject({ subjects: [], failed: false });
  // Once, not once per agent spelling.
  expect(requests.roots()).toHaveLength(before + 1);
});

it('does not take a root another server delivered for proof that the connected one has the drive', async () => {
  store.hydrateResourceFromJsonAd(
    home,
    JSON.stringify({ '@id': home, [core.properties.name]: 'Seen elsewhere' }),
  );
  serve(
    () => ({}),
    () => [],
  );
  const { result } = renderHook(() => useMyTasks('drive'));
  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current.failures).toMatchObject([
    { drive: home, error: { message: ROOT_MISSING } },
  ]);
  // The copy itself stays usable, with its name for the notice.
  expect(store.resources.get(home)?.title).toBe('Seen elsewhere');
});

it.each(['atomic:home', 'did:ad:home'])(
  'asks again by itself once the missing drive %s is loaded',
  async spelling => {
    let restored = false;
    const requests = serve(
      () => (restored ? { [home]: ['atomic:task'] } : {}),
      () => (restored ? [home, 'did:ad:home'] : []),
    );
    const { result } = renderHook(() => useMyTasks('drive'));
    await waitFor(() => expect(result.current.failed).toBe(true));
    await waitFor(() => expect(result.current.loading).toBe(false));

    // Failing again, and other changes, start nothing.
    await act(async () => {
      await store.reloadResource(spelling);
      update('atomic:other', work);
      await new Promise(resolve => setTimeout(resolve, 50));
    });
    expect(requests.queries()).toHaveLength(2);
    expect(result.current.failed).toBe(true);

    restored = true;
    await act(() => store.reloadResource(spelling));
    await waitFor(() => expect(result.current.failed).toBe(false));
    expect(result.current.subjects).toEqual(['atomic:task']);
    expect(requests.queries()).toHaveLength(4);
  },
);

it('asks again once after the sync of a failed drive, without looping when that fails too', async () => {
  const requests = serve(
    () => ({}),
    () => [],
  );
  const { result } = renderHook(() => useMyTasks('drive'));
  await waitFor(() => expect(result.current.failed).toBe(true));
  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(requests.queries()).toHaveLength(2);

  await act(async () => {
    store.finishDriveSync('did:ad:home', 1, Date.now());
    await new Promise(resolve => setTimeout(resolve, 50));
    store.startScheduledSave();
    store.finishScheduledSave();
    await new Promise(resolve => setTimeout(resolve, 50));
  });
  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current.failed).toBe(true);
  expect(requests.queries()).toHaveLength(4);
});

it('asks again once the drive got another server, before that one has synced', async () => {
  // The root is here already, from a backup: loading it is no news.
  store.hydrateResourceFromJsonAd(
    home,
    JSON.stringify({ '@id': home, [core.properties.name]: 'From the vault' }),
  );
  let moved = false;
  const requests = serve(
    () => (moved ? { [home]: ['atomic:task'] } : {}),
    () => (moved ? [home] : []),
  );
  const { result } = renderHook(() => useMyTasks('drive'));
  await waitFor(() => expect(result.current.failed).toBe(true));
  await waitFor(() => expect(result.current.loading).toBe(false));

  moved = true;
  await act(async () => {
    store.setDriveServer(home, cloud);
    store.setServerUrl(cloud, { connect: false });
    await new Promise(resolve => setTimeout(resolve, 50));
  });
  // Not before that server is connected.
  expect(requests.queries()).toHaveLength(2);
  await act(async () => store.setServerConnected(true));
  await waitFor(() => expect(result.current.failed).toBe(false));
  expect(result.current.subjects).toEqual(['atomic:task']);
  expect(requests.queries().at(-1)?.url.origin).toBe(cloud);
});

it('does not loop when the drive loads but its query keeps failing', async () => {
  let queries = 0;
  store.injectFetch(async input => {
    const url = new URL(String(input));

    if (url.searchParams.has('drive')) {
      queries++;

      return new Response('Broken', { status: 500 });
    }

    return new Response(
      JSON.stringify({ '@id': home, [core.properties.name]: 'Root' }),
    );
  });
  const { result } = renderHook(() => useMyTasks('drive'));
  await waitFor(() => expect(result.current.failed).toBe(true));
  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(queries).toBe(2);

  await act(async () => {
    await store.getResource(home);
    await new Promise(resolve => setTimeout(resolve, 50));
    store.notifyResourceUpdated(store.resources.get(home)!);
    await new Promise(resolve => setTimeout(resolve, 50));
  });
  expect(queries).toBe(4);
  expect(result.current.failed).toBe(true);
});

it('never asks a server about an unhosted drive, not even a server it once had', async () => {
  store.setDriveServer(home, cloud);
  store.registerUnhostedDrive(home);
  const fetch = vi.fn();
  store.injectFetch(fetch);
  vi.spyOn(store, 'queryLocalDb').mockResolvedValue({
    subjects: [],
    count: 0,
    resources: [],
  });
  const { result } = renderHook(() => useMyTasks('drive'));
  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current).toMatchObject({ subjects: [], failed: false });
  expect(fetch).not.toHaveBeenCalled();
});

it('lists failed drives in the order of the list, whichever answers first', async () => {
  store.injectFetch(async input => {
    const drive = new URL(String(input)).searchParams.get('drive');
    if (drive === home) await new Promise(done => setTimeout(done, 30));

    return new Response('Broken', { status: 500 });
  });
  const { result } = renderHook(() => useMyTasks('all'));

  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current.failures.map(({ drive }) => drive)).toEqual([
    home,
    work,
  ]);
});
