// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import {
  collections,
  ErrorType,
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

it('finds routines assigned to others only in the open drive and tracks removal', async () => {
  store.finishDriveSync(home, 1, Date.now());
  const local = vi
    .spyOn(store, 'queryLocalDb')
    .mockImplementation(async ({ property, drive, value }) => {
      const subjects =
        property === taskSchema.properties.repeat &&
        drive === home &&
        value === 'weekly'
          ? ['atomic:plants']
          : [];

      return { subjects, count: subjects.length, resources: [] };
    });
  const { result } = renderHook(() => useMyTasks('routines'));
  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current.subjects).toEqual(['atomic:plants']);
  expect(local.mock.calls.every(([q]) => q.drive === home)).toBe(true);
  await act(async () => {
    for (const drive of [home, work]) {
      const row = new Resource(drive + '-daily');
      row.applyHydratedValues([
        ['https://atomicdata.dev/properties/drive', drive],
        [taskSchema.properties.assignees, ['atomic:partner']],
        [taskSchema.properties.repeat, 'daily'],
      ]);
      row.loading = false;
      store.notifyResourceUpdated(row);
    }
  });
  expect(result.current.subjects).toEqual([
    'atomic:plants',
    'atomic:home-daily',
  ]);
  await act(async () => update('atomic:home-daily', home, ['atomic:partner']));
  expect(result.current.subjects).toEqual(['atomic:plants']);
});
