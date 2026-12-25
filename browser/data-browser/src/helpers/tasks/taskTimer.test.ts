import { describe, expect, it, vi } from 'vitest';
import {
  Agent,
  collections,
  core,
  dataBrowser,
  Resource,
  Store,
  taskSchema,
  workSchema,
} from '@tomic/react';
import {
  findTimeLog,
  formatElapsed,
  groupWeek,
  linkTimerEdits,
  pauseTaskTimer,
  readTimeLog,
  supportsTaskActivity,
} from './taskTimer';

vi.mock('loro-crdt/web', () => import('loro-crdt/nodejs'));

it.each([true, false])(
  'loads non-nested personal log members from their own node on team-drive reload (socket connected: %s)',
  async connected => {
    const personal = 'https://personal.example.com';
    const agent = await Agent.generateNonExtractable();
    const home = 'atomic:home';
    agent.privateDrive = home;
    const store = new Store({
      agent,
      serverUrl: 'https://team.example.com',
      connect: false,
      requireOnlineWrites: true,
    });
    store.setDrive('atomic:team');
    store.setServerConnected(connected);
    store.setDriveServerResolver(drive =>
      drive === home ? personal : undefined,
    );
    const table = 'atomic:time-log';
    const interval = 'atomic:interval';
    const now = new Date();
    const reads: string[] = [];

    store.injectFetch(async input => {
      const url = new URL(String(input));
      reads.push(url.origin);

      if (url.origin !== personal) {
        return new Response(
          'Resource not found. DID Resource atomic:time-log not found locally',
          { status: 404 },
        );
      }

      if (url.pathname === '/query') {
        const tables = url.searchParams.get('value') === home;

        return Response.json({
          '@id': String(input),
          [collections.properties.members]: [tables ? table : interval],
          [collections.properties.totalMembers]: 1,
        });
      }

      if (url.searchParams.get('subject') === table)
        return Response.json({
          '@id': table,
          [core.properties.parent]: home,
          [core.properties.localId]: 'installation:atomic.task-time.v1:time',
        });

      return Response.json({
        '@id': interval,
        [core.properties.parent]: table,
        [workSchema.properties.start]: now.getTime(),
        [workSchema.properties.end]: now.getTime() + 1000,
      });
    });

    const log = await findTimeLog(store, agent.subject!);
    expect(log.table?.subject).toBe(table);
    expect(log.latest?.subject).toBe(interval);
    store.evictResource(interval, false);
    expect(await readTimeLog(store, agent.subject!, table, now)).toHaveLength(
      1,
    );
    expect(new Set(reads)).toEqual(new Set([personal]));
  },
);

describe('timer activity', () => {
  const me = 'atomic:agent:me';
  const drive = 'atomic:drive';
  const key = '2a'.repeat(32);
  const { activityKey } = taskSchema.properties;
  const { about } = dataBrowser.properties;
  const { start, end } = workSchema.properties;

  async function setup() {
    const store = new Store({
      serverUrl: 'https://example.com',
      connect: false,
    });
    vi.spyOn(store, 'getAgent').mockReturnValue({ subject: me } as Agent);
    vi.spyOn(store, 'getProperty').mockResolvedValue(undefined as never);
    const task = new Resource('atomic:task');
    const row = new Resource('atomic:interval');
    task.setStore(store);
    row.setStore(store);
    await task.set('https://atomicdata.dev/properties/drive', drive, false);
    await row.set(about, task.subject, false);
    await row.set(start, 1, false);
    vi.spyOn(store, 'getResource').mockResolvedValue(task);
    vi.spyOn(task, 'canWrite').mockResolvedValue([true, undefined]);
    vi.spyOn(task, 'save').mockResolvedValue('persisted');
    vi.spyOn(row, 'save').mockResolvedValue('persisted');
    const controller = new AbortController();
    const link = () => linkTimerEdits(store, me, row, controller.signal);

    return { store, task, row, controller, link };
  }

  it('reuses the existing drive and activity key without rewriting the task', async () => {
    const { store, task, link } = await setup();
    await task.set(activityKey, key, false);
    const startWork = vi.spyOn(store, 'startTaskWork');
    await link();
    expect(startWork).toHaveBeenCalledWith(task.subject, drive, key);
    expect(task.save).not.toHaveBeenCalled();
  });

  it('leaves unhosted tasks and read-only tasks without a key unlinked', async () => {
    const { store, task, link } = await setup();
    vi.spyOn(store, 'isUnhostedSubject').mockReturnValue(true);
    expect(supportsTaskActivity(store, task)).toBe(false);
    await link();
    expect(task.canWrite).not.toHaveBeenCalled();
    vi.mocked(store.isUnhostedSubject).mockReturnValue(false);
    vi.mocked(task.canWrite).mockResolvedValue([false, 'Read only']);
    expect(supportsTaskActivity(store, task)).toBe(true);
    await link();
    expect(task.get(activityKey)).toBeUndefined();
    expect(task.save).not.toHaveBeenCalled();
    expect(store.getWorkingTask()).toBeUndefined();
  });

  it.each(['abort', 'switch'])(
    'ignores a key saved after a late %s',
    async reason => {
      const { store, task, row, controller, link } = await setup();
      vi.mocked(task.save).mockImplementationOnce(async () => {
        if (reason === 'abort') controller.abort();
        else await row.set(about, 'atomic:next', false);
        store.startTaskWork('atomic:next', drive, key);

        return 'persisted' as const;
      });
      await link();
      expect(store.getWorkingTask()).toBe('atomic:next');
    },
  );

  it('seals pending edits before writing the private interval end', async () => {
    const { store, task, row } = await setup();
    store.startTaskWork(task.subject, drive, key);
    const stop = vi.spyOn(store, 'stopTaskWork');
    const set = vi.spyOn(row, 'set');
    await pauseTaskTimer(store, me, row);
    expect(stop).toHaveBeenCalledBefore(set);
    expect(set).toHaveBeenCalledWith(end, expect.any(Number));
    expect(row.save).toHaveBeenCalledOnce();
    expect(store.getWorkingTask()).toBeUndefined();
  });
});

it('shows compact localized intervals, including a timer that just started', () => {
  expect(formatElapsed(-1)).toBe('0s');
  expect(formatElapsed(4000)).toBe('4s');
  expect(formatElapsed(64000)).toBe('1m 4s');
  expect(formatElapsed(3600000)).toBe('1h');
  expect(formatElapsed(3661000)).toBe('1h 1m');
  expect(formatElapsed(3661000, 'nl')).toMatch(/1\s*u/);
});

it('splits completed time at the local week boundary and totals all intervals by project', () => {
  const sunday = new Date(2026, 11, 13, 23, 50).getTime();
  const monday = new Date(2026, 11, 14, 0, 20).getTime();
  const tuesday = new Date(2026, 11, 15, 11, 0);
  expect(
    groupWeek(
      [
        {
          start: sunday,
          end: monday,
          task: 'task',
          project: 'project',
        },
        {
          start: monday,
          end: monday + 10_000,
          task: 'other',
          project: 'project',
        },
        {
          start: monday,
          end: monday - 10_000,
          project: 'invalid',
        },
      ],
      'project',
      tuesday,
    ),
  ).toEqual([['project', 20 * 60_000 + 10_000]]);
});
