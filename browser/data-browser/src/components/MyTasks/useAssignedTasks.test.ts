// @vitest-environment jsdom
// @wc-ignore-file
import { act, cleanup, renderHook } from '@testing-library/react';
import {
  AtomicError,
  core,
  dataBrowser,
  ErrorType,
  localNetworkHeldError,
  Resource,
  Store,
  taskSchema,
} from '@tomic/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { TaskDriveFailure } from '../../hooks/useMyTasks';
import { useAssignedTasks } from './useAssignedTasks';

const home = 'atomic:home';
const work = 'atomic:work';
const resources = new Map<string, Resource>();
const driveBySubject = new Map<string, string>();
const failures: TaskDriveFailure[] = [];
const names = new Map<string, string>();
const retry = vi.fn();
let store: Store;

vi.mock('loro-crdt/web', () => import('loro-crdt/nodejs'));
vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useStore: () => store,
  useResources: () => resources,
}));
vi.mock('../../hooks/useMyTasks', () => ({
  useMyTasks: () => ({
    subjects: [...driveBySubject.keys()],
    driveBySubject,
    failures,
    loading: false,
    catalogName: (drive: string) =>
      drive === home ? 'Home' : names.get(drive),
    canForget: (drive: string) => drive !== home,
    retry,
  }),
}));
vi.mock('./useTaskSearch', () => ({
  useTaskSearch: (rows: Resource[]) => rows,
}));

beforeEach(() => {
  store = new Store({ serverUrl: 'https://example.com', connect: false });
  const root = new Resource(work);
  root.applyHydratedValues([[core.properties.name, 'Project']]);
  store.resources.set(store.normalizeSubject(work), root);
});

afterEach(() => {
  cleanup();
  store.unregisterUnhostedDrive(home);
  resources.clear();
  driveBySubject.clear();
  failures.length = 0;
  names.clear();
  vi.restoreAllMocks();
  retry.mockClear();
});

function missing(subject: string, drive: string, error: Error) {
  const row = new Resource(subject);
  row.setError(error);
  resources.set(subject, row);
  driveBySubject.set(subject, drive);
}

it('distinguishes a failed drive from unreadable tasks grouped by cause without leaking server details', () => {
  const denied = new AtomicError('private request URL', ErrorType.Unauthorized);
  failures.push({ drive: home, error: denied });
  missing('atomic:a', work, denied);
  missing('atomic:b', work, denied);
  missing(
    'atomic:c',
    work,
    new Error('DID Resource private-id not found locally'),
  );

  const { result } = renderHook(() => useAssignedTasks('atomic:me', 'all'));
  const issues = result.current.loadNotice?.issues;
  expect(issues).toMatchObject([
    {
      summary: 'Couldn’t load tasks from Home',
      reason: expect.stringContaining('access'),
    },
    {
      summary: 'Couldn’t open 2 tasks in Project',
      reason: expect.stringContaining('access'),
    },
    {
      summary: 'Couldn’t open one task in Project',
      reason: expect.stringContaining('this device'),
    },
  ]);
  expect(JSON.stringify(issues)).not.toContain('private');
});

it('names many missing drives in one line instead of one per drive', () => {
  for (let i = 0; i < 5; i++)
    failures.push({
      drive: i === 0 ? home : `atomic:drive${i}`,
      error: new Error('DID Resource atomic:x not found locally'),
    });

  const { result } = renderHook(() => useAssignedTasks('atomic:me', 'all'));
  expect(result.current.loadNotice?.issues).toMatchObject([
    {
      summary: expect.stringMatching(/from Home, .+ and 2 more$/),
      reason: expect.stringMatching(/^These drives aren’t .+ Open them /),
    },
  ]);

  failures.length = 1;
  const one = renderHook(() => useAssignedTasks('atomic:me', 'all'));
  expect(one.result.current.loadNotice?.issues).toMatchObject([
    {
      summary: 'Couldn’t load tasks from Home',
      reason: expect.stringMatching(/^This drive isn’t .+ Open it /),
    },
  ]);
});

it('gives one line per server that cannot be reached, with names and never an address as a name', () => {
  const down = new AtomicError('Failed to fetch', ErrorType.Transport);
  const old = Array.from(
    { length: 9 },
    (_, i) => `http://localhost:9883/drive/2ttt7w46e${i}`,
  );
  for (const drive of old) failures.push({ drive, error: down });
  names.set(old[4], 'Recipes').set(old[7], 'Test drive');
  failures.push({ drive: 'http://dawdawd/drive/a', error: down });
  failures.push({ drive: 'http://dawdawd/drive/b', error: down });
  failures.push({ drive: 'https://old.example/x', error: down });

  const { result } = renderHook(() => useAssignedTasks('atomic:me', 'all'));
  const issues = result.current.loadNotice!.issues;
  expect(issues.map(({ summary, reason }) => [summary, reason])).toEqual([
    [
      'Couldn’t reach localhost:9883',
      '9 drives there: Recipes, Test drive and 7 more',
    ],
    ['Couldn’t reach dawdawd', '2 drives there'],
    ['Couldn’t reach old.example', 'One drive there'],
  ]);
  expect(issues.map(({ removable }) => removable?.length)).toEqual([9, 2, 1]);
  // In the confirmation the address does tell unnamed drives apart.
  expect(issues[0].removable?.slice(3, 5)).toEqual([
    { subject: old[3], name: undefined },
    { subject: old[4], name: 'Recipes' },
  ]);

  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  const offline = renderHook(() => useAssignedTasks('atomic:me', 'all'));
  expect(
    offline.result.current.loadNotice!.issues.some(issue => issue.removable),
  ).toBe(false);
});

it.each([
  ['no access', new AtomicError('no', ErrorType.Unauthorized)],
  ['slow', new Error('No answer in time')],
  [
    'an atomic drive’s server is down',
    new AtomicError('x', 'Transport' as ErrorType),
  ],
  ['a server error', new AtomicError('x', ErrorType.Server)],
  // It may still be in Cloud Vault or on a team's server.
  [
    'a drive that is not here',
    new Error('DID Resource atomic:x not found locally'),
  ],
])('offers no removal for %s', (_name, error) => {
  failures.push({ drive: 'atomic:other', error });
  const { result } = renderHook(() => useAssignedTasks('atomic:me', 'all'));
  expect(result.current.loadNotice?.issues).toHaveLength(1);
  expect(result.current.loadNotice?.issues[0].removable).toBeUndefined();
});

it('does not call a server down that was never asked', () => {
  failures.push(
    {
      drive: 'http://nas.local/drive/a',
      error: localNetworkHeldError('http://nas.local/drive/a'),
    },
    {
      drive: 'http://localhost:9883/drive/b',
      error: new AtomicError(
        'Not fetched: http://localhost:9883/drive/b is on this device’s loopback address',
        ErrorType.Transport,
      ),
    },
  );
  names.set('http://nas.local/drive/a', 'Recipes');
  names.set('http://localhost:9883/drive/b', 'Garden');
  const { result } = renderHook(() => useAssignedTasks('atomic:me', 'all'));
  const issues = result.current.loadNotice!.issues;
  expect(issues).toMatchObject([
    {
      summary: 'Couldn’t load tasks from Recipes, Garden',
      reason: expect.stringMatching(/^Open the drives to check/),
    },
  ]);
  expect(issues[0].removable).toBeUndefined();
});

it('retries hosted tasks on their original drive and keeps unhosted retries local', async () => {
  store.registerUnhostedDrive(home);
  const error = new Error('read failed');
  missing('atomic:a', home, error);
  missing('atomic:b', work, error);
  const local = vi.spyOn(store, 'getLocalResource').mockRejectedValue(error);
  const remote = vi
    .spyOn(store, 'fetchResourceFromServer')
    .mockRejectedValue(error);
  const { result } = renderHook(() => useAssignedTasks('atomic:me', 'all'));

  await act(async () => {
    await result.current.loadNotice?.retry();
  });
  expect(local.mock.calls).toEqual([['atomic:a']]);
  expect(remote.mock.calls).toEqual([['atomic:b', { drive: work }]]);
  expect(result.current.loadNotice?.busy).toBe(false);
});

it('leaves out a remembered task that was assigned to somebody else since', () => {
  for (const [subject, assignees] of [
    ['atomic:mine', ['atomic:me']],
    ['atomic:theirs', ['atomic:other']],
  ] as const) {
    const row = new Resource(subject);
    row.applyHydratedValues([
      [taskSchema.properties.assignees, [...assignees]],
    ]);
    row.loading = false;
    resources.set(subject, row);
    driveBySubject.set(subject, work);
  }

  const { result } = renderHook(() => useAssignedTasks('atomic:me'));
  expect(result.current.tasks.map(task => task.subject)).toEqual([
    'atomic:mine',
  ]);
  expect(result.current.tasks[0].drive).toBe(work);
  expect(result.current.pending).toBe(false);
});

it('leaves out an open subtask while its parent is done, and brings it back', async () => {
  const { assignees, completedAt, status } = taskSchema.properties;
  const rowClass = 'atomic:task-class';

  const known = (subject: string, values: [string, unknown][]) => {
    const resource = new Resource(subject);
    resource.setStore(store);
    resource.applyHydratedValues(values as never);
    resource.loading = false;
    store.resources.set(store.normalizeSubject(subject), resource);

    return resource;
  };

  known(rowClass, [[core.properties.recommends, [status]]]);
  const parent = known('atomic:parent', [[core.properties.isA, [rowClass]]]);

  // A comment's task under the same row is work of its own.
  for (const [subject, isA, at] of [
    ['atomic:open', [rowClass], undefined],
    ['atomic:ticked', [rowClass], 5],
    ['atomic:comment', [], undefined],
  ] as const) {
    const row = known(subject, [
      [core.properties.parent, parent.subject],
      [core.properties.isA, [...isA]],
      [assignees, ['atomic:me']],
      ...(at ? [[completedAt, at] as [string, unknown]] : []),
    ]);
    resources.set(subject, row);
    driveBySubject.set(subject, work);
  }

  const { result } = renderHook(() => useAssignedTasks('atomic:me'));
  const shown = () => result.current.tasks.map(task => task.subject);
  expect(shown()).toEqual(['atomic:open', 'atomic:ticked', 'atomic:comment']);

  await act(async () => {
    await parent.set(completedAt, 10, false);
    store.notifyResourceUpdated(parent);
  });
  expect(shown()).toEqual(['atomic:ticked', 'atomic:comment']);

  await act(async () => {
    parent.remove(completedAt);
    store.notifyResourceUpdated(parent);
  });
  expect(shown()).toEqual(['atomic:open', 'atomic:ticked', 'atomic:comment']);
});

it('leaves out a task once a folder above its parent goes to the Trash', async () => {
  const known = (subject: string, values: [string, unknown][]) => {
    const resource = new Resource(subject);
    resource.applyHydratedValues(values as never);
    resource.loading = false;
    store.addResource(resource);

    return store.resources.get(store.normalizeSubject(subject))!;
  };

  store.resources.delete(work);
  known(work, [[dataBrowser.properties.trashFolder, 'atomic:trash']]);
  known('atomic:trash', [[core.properties.parent, work]]);
  known('atomic:table', [[core.properties.parent, 'atomic:folder']]);
  const reads = vi
    .spyOn(store, 'fetchResourceFromServer')
    .mockReturnValue(new Promise(() => {}));
  store.setServerConnected(true);

  for (const subject of ['atomic:a', 'atomic:b']) {
    const task = known(subject, [
      [core.properties.parent, 'atomic:table'],
      [taskSchema.properties.assignees, ['atomic:me']],
    ]);
    resources.set(subject, task);
    driveBySubject.set(subject, work);
  }

  const { result } = renderHook(() => useAssignedTasks('atomic:me'));
  const shown = () => result.current.tasks.map(task => task.subject);
  // The query listed them, so they stay while the folder is loading.
  expect(shown()).toEqual(['atomic:a', 'atomic:b']);
  await vi.waitFor(() =>
    expect(
      reads.mock.calls.filter(([subject]) => subject === 'atomic:folder'),
    ).toEqual([['atomic:folder', { drive: work }]]),
  );

  await act(async () => {
    known('atomic:folder', [[core.properties.parent, 'atomic:trash']]);
  });
  expect(shown()).toEqual([]);
});
