// @vitest-environment jsdom
// @wc-ignore-file
import { act, cleanup, renderHook } from '@testing-library/react';
import {
  AtomicError,
  core,
  ErrorType,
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
    catalogName: (drive: string) => (drive === home ? 'Home' : undefined),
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
