import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Agent,
  collections,
  core,
  dataBrowser,
  Resource,
  SaveQueuedError,
  Store,
  taskSchema,
  workSchema,
} from '@tomic/react';
import {
  editTaskInterval,
  findTimeLog,
  formatElapsed,
  groupDays,
  groupWeek,
  intervalProblem,
  linkTimerEdits,
  localMinute,
  moveWeek,
  parseMinute,
  patchIntervals,
  pauseTaskTimer,
  readTimeLog,
  supportsTaskActivity,
  trashTaskInterval,
  watchTimeLog,
  weekOf,
  wholeMinutes,
  withDuration,
  type WorkInterval,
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
    expect(
      await readTimeLog(store, agent.subject!, table, weekOf(now)),
    ).toHaveLength(1);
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
          subject: 'a',
          start: sunday,
          end: monday,
          task: 'task',
          project: 'project',
        },
        {
          subject: 'b',
          start: monday,
          end: monday + 10_000,
          task: 'other',
          project: 'project',
        },
        {
          subject: 'c',
          start: monday,
          end: monday - 10_000,
          project: 'invalid',
        },
      ],
      'project',
      weekOf(tuesday),
    ),
  ).toEqual([['project', 20 * 60_000 + 10_000]]);
});

/** A local time in December 2026. The 14th is a Monday. */
const at = (day: number, hour: number, minute = 0, second = 0) =>
  new Date(2026, 11, day, hour, minute, second).getTime();

describe('weeks and days', () => {
  afterEach(() => void vi.unstubAllEnvs());

  const week = weekOf(new Date(at(16, 12)));

  it('runs from Monday to Sunday, also from a Sunday night', () => {
    expect(week).toEqual({ start: at(14, 0), end: at(21, 0) });
    expect(weekOf(new Date(at(20, 23, 59)))).toEqual(week);
  });

  it('moves by calendar weeks across a clock change', () => {
    vi.stubEnv('TZ', 'Europe/Amsterdam');
    expect(new Date(2026, 6, 1).getTimezoneOffset()).toBe(-120);
    let current = weekOf(new Date(2026, 0, 1));

    for (let i = 0; i < 53; i++) {
      const next = moveWeek(current, 1);
      expect(next.start).toBe(current.end);
      expect(new Date(next.start).getHours()).toBe(0);
      expect(new Date(next.start).getDay()).toBe(1);
      expect(moveWeek(next, -1)).toEqual(current);
      current = next;
    }
  });

  it('lists a week per day, newest first, cut at the week boundary', () => {
    const interval = (subject: string, start: number, end: number) => ({
      subject,
      start,
      end,
    });
    const days = groupDays(
      [
        interval('from sunday', at(13, 23, 50), at(14, 0, 20)),
        interval('morning', at(16, 9), at(16, 10)),
        interval('over midnight', at(16, 23, 30), at(17, 0, 30)),
        interval('overlapping', at(16, 9, 30), at(16, 9, 45)),
        interval('next week', at(21, 9), at(21, 10)),
        interval('previous week', at(12, 9), at(12, 10)),
        interval('into next week', at(20, 23), at(21, 1)),
      ],
      week,
    );
    expect(
      days.map(({ day, total, intervals }) => [
        day,
        total / 60_000,
        intervals.map(({ subject }) => subject),
      ]),
    ).toEqual([
      ['2026-12-20', 60, ['into next week']],
      ['2026-12-16', 135, ['over midnight', 'overlapping', 'morning']],
      ['2026-12-14', 20, ['from sunday']],
    ]);
  });
});

describe('editing an interval in the form', () => {
  const stored = { start: at(16, 14, 10, 20), end: at(16, 14, 32, 45) };

  it('keeps the seconds of a time that was not really changed', () => {
    expect(localMinute(stored.start)).toBe('2026-12-16T14:10');
    expect(parseMinute('2026-12-16T14:10', stored.start)).toBe(stored.start);
    expect(parseMinute('2026-12-16T14:09', stored.start)).toBe(at(16, 14, 9));
    expect(localMinute(parseMinute('', stored.start))).toBe('');
  });

  it('moves the end with the duration and restores it with its seconds', () => {
    expect(wholeMinutes(stored)).toBe(22);
    const shorter = withDuration(stored, 10, stored);
    expect(shorter).toEqual({ start: stored.start, end: at(16, 14, 20, 20) });
    expect(withDuration(shorter, 22, stored)).toEqual(stored);
    const earlier = { ...stored, start: at(16, 14, 0) };
    expect(withDuration(earlier, 32, stored)).toEqual(earlier);
    expect(withDuration(earlier, 40, stored).end).toBe(at(16, 14, 40));
  });

  it('keeps an interval of a few seconds, and an end without a start', () => {
    const short = { start: at(16, 14, 10, 5), end: at(16, 14, 10, 15) };
    expect(withDuration(short, 0, short)).toEqual(short);
    const cleared = { ...short, start: NaN };
    expect(withDuration(cleared, 5, short)).toEqual(cleared);
  });

  it('names what is wrong with the times', () => {
    const now = at(16, 15);
    expect(intervalProblem(stored, undefined, now)).toBeUndefined();
    expect(intervalProblem({ ...stored, end: NaN }, undefined, now)).toBe(
      'missing',
    );
    expect(
      intervalProblem({ ...stored, end: stored.start }, undefined, now),
    ).toBe('order');
    expect(intervalProblem({ ...stored, end: now + 1 }, undefined, now)).toBe(
      'future',
    );
    expect(intervalProblem(stored, stored.end, now)).toBeUndefined();
    expect(intervalProblem(stored, stored.end - 1, now)).toBe('running');
  });
});

describe('the time log', () => {
  afterEach(() => void vi.useRealTimers());

  const me = 'atomic:agent:me';
  const home = 'atomic:home';
  const table = 'atomic:time-log';
  const { start, end } = workSchema.properties;
  const week = weekOf(new Date(at(16, 12)));

  /** A store whose private drive answers queries the way the server and the
   * local database do: a missing value sorts before every other one. */
  async function setup(rows: Record<string, [number, number?]>) {
    vi.useFakeTimers({ now: at(17, 12), toFake: ['Date'] });
    const agent = { subject: me, privateDriveSubject: async () => home };
    const store = new Store({
      serverUrl: 'https://team.example.com',
      connect: false,
      requireOnlineWrites: true,
    });
    vi.spyOn(store, 'getAgent').mockReturnValue(agent as unknown as Agent);
    store.setServerConnected(true);
    store.setDriveServerResolver(drive =>
      drive === home ? 'https://personal.example.com' : undefined,
    );
    const read: string[] = [];

    store.injectFetch(async input => {
      const url = new URL(String(input));

      if (url.pathname === '/query') {
        const sort = url.searchParams.get('sort_by') === start ? 0 : 1;
        const size = Number(url.searchParams.get('page_size'));
        const page = Number(url.searchParams.get('current_page'));
        const sorted = Object.keys(rows).sort(
          (a, b) => (rows[a][sort] ?? 0) - (rows[b][sort] ?? 0),
        );
        if (url.searchParams.get('sort_desc') === 'true') sorted.reverse();
        const members =
          url.searchParams.get('value') === home ? [table] : sorted;

        return Response.json({
          '@id': String(input),
          [collections.properties.members]: members.slice(
            page * size,
            (page + 1) * size,
          ),
          [collections.properties.totalMembers]: members.length,
        });
      }

      const subject = url.searchParams.get('subject')!;
      if (subject === table)
        return Response.json({
          '@id': table,
          [core.properties.parent]: home,
          [core.properties.localId]: 'installation:atomic.task-time.v1:time',
        });
      read.push(subject);
      const [from, to] = rows[subject];

      return Response.json({
        '@id': subject,
        [core.properties.parent]: table,
        [core.properties.name]: 'A task',
        [start]: from,
        ...(to === undefined ? {} : { [end]: to }),
      });
    });

    return { store, read };
  }

  const subjects = (rows: WorkInterval[]) =>
    rows.map(({ subject }) => subject).sort();

  it('finds an interval behind a shorter one that started later', async () => {
    const { store, read } = await setup({
      'atomic:running': [at(17, 11)],
      // Began before Monday, and overlaps the short one that ended before it.
      'atomic:long': [at(12, 9), at(14, 9)],
      'atomic:short': [at(13, 9), at(13, 10)],
      // More than one page of older ones.
      ...Object.fromEntries(
        Array.from({ length: 60 }, (_, i) => [
          `atomic:old-${i}`,
          [at(10, 9, i), at(10, 10, i)] as [number, number],
        ]),
      ),
    });
    expect(subjects(await readTimeLog(store, me, table, week))).toEqual([
      'atomic:long',
    ]);
    // It stops at the first one that ended before the week.
    expect(read).toContain('atomic:old-59');
    expect(read).not.toContain('atomic:old-0');
  });

  it('reads an earlier week past everything after it', async () => {
    const { store } = await setup({
      'atomic:now': [at(16, 9), at(16, 10)],
      'atomic:over': [at(13, 23), at(14, 1)],
      'atomic:then': [at(9, 9), at(9, 10)],
      'atomic:before': [at(1, 9), at(1, 10)],
    });
    expect(
      subjects(await readTimeLog(store, me, table, moveWeek(week, -1))),
    ).toEqual(['atomic:over', 'atomic:then']);
  });

  const setupEdit = async (rows: Record<string, [number, number?]>) => {
    const { store } = await setup(rows);
    const { latest } = await findTimeLog(store, me);
    await readTimeLog(store, me, table, week);
    const row = await store.getResource('atomic:done');
    vi.spyOn(store, 'getProperty').mockResolvedValue(undefined as never);
    const save = vi.spyOn(row, 'save').mockResolvedValue('persisted');
    const set = vi.spyOn(row, 'set');

    return { store, latest, row, save, set };
  };

  it('writes only the time that changed', async () => {
    const { store, row, save, set } = await setupEdit({
      'atomic:done': [at(16, 9, 0, 12), at(16, 10, 0, 34)],
    });
    expect(
      await editTaskInterval(store, me, 'atomic:done', { end: at(16, 9, 30) }),
    ).toBeUndefined();
    expect(set).toHaveBeenCalledOnce();
    expect(row.get(start)).toBe(at(16, 9, 0, 12));
    expect(row.get(end)).toBe(at(16, 9, 30));
    expect(save).toHaveBeenCalledOnce();
  });

  it('refuses a finished interval that ends after the running timer began', async () => {
    const { store, latest, set } = await setupEdit({
      'atomic:running': [at(17, 11)],
      'atomic:done': [at(16, 9), at(16, 10)],
    });
    expect(latest?.subject).toBe('atomic:running');
    const edit = (change: { start?: number; end?: number }) =>
      editTaskInterval(store, me, 'atomic:done', change);
    expect(await edit({ start: at(17, 11, 5), end: at(17, 11, 10) })).toBe(
      'running',
    );
    expect(set).not.toHaveBeenCalled();
    expect(await edit({ end: at(17, 11) })).toBeUndefined();
  });

  it('puts the old times back when saving fails', async () => {
    const { store, row, save } = await setupEdit({
      'atomic:done': [at(16, 9), at(16, 10)],
    });
    save.mockRejectedValue(new Error('No connection'));
    await expect(
      editTaskInterval(store, me, 'atomic:done', { end: at(16, 9, 30) }),
    ).rejects.toThrow('No connection');
    expect(row.get(end)).toBe(at(16, 10));
  });

  it('keeps an edit that waits to be delivered', async () => {
    const { store, row, save } = await setupEdit({
      'atomic:done': [at(16, 9), at(16, 10)],
    });
    save.mockRejectedValue(new SaveQueuedError());
    expect(
      await editTaskInterval(store, me, 'atomic:done', { end: at(16, 9, 30) }),
    ).toBeUndefined();
    expect(row.get(end)).toBe(at(16, 9, 30));
  });

  it('keeps an interval in the Trash when that waits to be delivered', async () => {
    const { store, row } = await setupEdit({
      'atomic:done': [at(16, 9), at(16, 10)],
    });
    const getResource = store.getResource.bind(store);
    vi.spyOn(store, 'getResource').mockImplementation(async subject =>
      subject === home ? new Resource(home) : getResource(subject),
    );
    vi.spyOn(store, 'trash')
      // Queued before the interval itself was moved: nothing was deleted.
      .mockRejectedValueOnce(new SaveQueuedError())
      .mockImplementationOnce(async () => {
        await row.set(core.properties.parent, 'atomic:trash', false);
        throw new SaveQueuedError();
      });
    await expect(trashTaskInterval(store, me, 'atomic:done')).rejects.toThrow(
      SaveQueuedError,
    );
    await trashTaskInterval(store, me, 'atomic:done');
    expect(row.get(core.properties.parent)).toBe('atomic:trash');
  });

  it('puts an interval back in the log when trashing it fails', async () => {
    const { store, row } = await setupEdit({
      'atomic:done': [at(16, 9), at(16, 10)],
    });
    const getResource = store.getResource.bind(store);
    vi.spyOn(store, 'getResource').mockImplementation(async subject =>
      subject === home ? new Resource(home) : getResource(subject),
    );
    vi.spyOn(store, 'trash').mockImplementation(async () => {
      await row.set(core.properties.parent, 'atomic:trash', false);
      throw new Error('No connection');
    });
    await expect(trashTaskInterval(store, me, 'atomic:done')).rejects.toThrow(
      'No connection',
    );
    expect(row.get(core.properties.parent)).toBe(table);
  });

  it('tells about edited and trashed rows, and not about other resources', async () => {
    const { store, row } = await setupEdit({
      'atomic:done': [at(16, 9), at(16, 10)],
    });
    let rows = await readTimeLog(store, me, table, week);
    const before = rows;
    const changed = vi.fn((subject: string, interval?: WorkInterval) => {
      rows = patchIntervals(rows, subject, interval);
    });
    const stop = watchTimeLog(store, table, changed);

    store.notifyResourceUpdated(row);
    expect(rows).toBe(before);
    await row.set(end, at(16, 9, 30));
    store.notifyResourceUpdated(row);
    expect(rows).toEqual([{ ...before[0], end: at(16, 9, 30) }]);
    await row.set(core.properties.parent, 'atomic:trash');
    store.notifyResourceUpdated(row);
    expect(rows).toEqual([]);

    changed.mockClear();
    store.notifyResourceUpdated(await store.getResource(table));
    expect(changed).not.toHaveBeenCalled();
    stop();
    store.notifyResourceUpdated(row);
    expect(changed).not.toHaveBeenCalled();
  });
});
