import { afterEach, expect, it, vi } from 'vitest';
import {
  CollectionBuilder,
  core,
  dataBrowser,
  preferencesSchema,
  taskSchema,
  type Store,
} from '@tomic/react';
import { buildTableFromSpec } from '@tomic/table-page/TablePage/createTableFromSpec';
import {
  findOnboardingBoard,
  installOnboardingBoard,
  installWelcomeTasks,
  onboardingTaskId,
  syncOnboardingBoard,
} from './onboardingBoard';
import { startMappedTask } from './workflow';
import { setDone } from './done';

vi.mock('@tomic/table-page/TablePage/createTableFromSpec', () => ({
  buildTableFromSpec: vi.fn(),
}));

const me = 'atomic:agent:me';
const { parent, read, localId, name } = core.properties;
const { assignees, body, status, completedAt } = taskSchema.properties;
const steps = [
  {
    id: 'name',
    title: 'Geef je drive een naam',
    description: 'Naam',
    done: true,
  },
  { id: 'timer', title: 'Houd de tijd bij', description: 'Pauzeer de timer' },
  { id: 'finish', title: 'Rond af', description: 'Vink deze taak af' },
] as const;

function fake(subject: string, values: Record<string, unknown> = {}) {
  return {
    subject,
    hasClasses: (_: string) => true,
    canWrite: async () => [true],
    getSubjects: (prop: string) => values[prop] ?? [],
    get: (prop: string) => values[prop],
    set: async (prop: string, value: unknown) => {
      values[prop] = value;
    },
    save: vi.fn(async () => {}),
  };
}

function world() {
  const drive = fake('drive');
  const table = fake('board', {
    [parent]: drive.subject,
    [core.properties.classtype]: 'rowClass',
  });
  const resources = new Map([
    [drive.subject, drive],
    [table.subject, table],
  ]);
  const children = (p: string) =>
    [...resources.values()].filter(r => r.get(parent) === p);
  vi.spyOn(CollectionBuilder.prototype, 'build').mockImplementation(
    () => children(table.subject).map(r => r.subject) as never,
  );
  vi.mocked(buildTableFromSpec).mockResolvedValue({
    tableSubject: table.subject,
    classSubject: 'rowClass',
    columns: {},
    tags: {},
    rowSubjects: [],
    views: {},
  });
  const store = {
    getDrive: () => 'shared',
    privateDriveSubject: async () => drive.subject,
    getAgent: () => ({ subject: me }),
    getResource: async (id: string) => resources.get(id),
    findByLocalId: async (_drive: string, p: string, key: string) =>
      children(p).find(row => row.get(localId) === key),
    newResource: vi.fn(
      async (opts: { parent: string; propVals: Record<string, unknown> }) => {
        const row = fake('row' + resources.size, {
          [parent]: opts.parent,
          ...opts.propVals,
        });
        resources.set(row.subject, row);

        return row;
      },
    ),
  } as unknown as Store;
  const install = () => installOnboardingBoard(store, me, 'Aan de slag', steps);

  return { store, table, drive, install, resources };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it('recognises practice steps only by their namespaced local ID', () => {
  expect(onboardingTaskId('atomic.onboarding.v1:timer')).toBe('timer');
  expect(onboardingTaskId('atomic.onboarding.v1:finish')).toBe('finish');
  expect(onboardingTaskId('another:timer')).toBeUndefined();
  expect(onboardingTaskId(undefined)).toBeUndefined();
});

it('creates one private Kanban, including translated assignments and progress', async () => {
  const { install, store, resources } = world();
  const [board, duplicate] = await Promise.all([install(), install()]);
  expect(duplicate).toEqual(board);
  expect(buildTableFromSpec).toHaveBeenCalledTimes(1);
  expect(buildTableFromSpec).toHaveBeenCalledWith(
    store,
    expect.objectContaining({
      name: 'Aan de slag',
      views: [expect.objectContaining({ kind: 'kanban', default: true })],
    }),
    expect.objectContaining({ parent: 'drive', driveSubject: 'drive' }),
  );
  const row = resources.get(board.rows.timer!)!;
  expect(row.get(assignees)).toEqual([me]);
  expect(row.get(name)).toBe(steps[1].title);
  expect(row.get(body)).toBe(steps[1].description);
  expect(resources.get(board.rows.name!)!.get(completedAt)).toBeTypeOf(
    'number',
  );
  await row.set(name, 'Renamed');
  resources.delete(board.rows.finish!);
  const found = await install();
  expect(found.rows.finish).toBeUndefined();
  expect(found.rows.timer).toBe(row.subject);
  expect(row.get(name)).toBe('Renamed');
  expect(store.newResource).toHaveBeenCalledTimes(3);
});

it('moves the timer through Doing to Done on pause and keeps the finish step manual', async () => {
  const { install, resources, store } = world();
  const board = await install();
  const timer = await store.getResource(board.rows.timer!);
  const finish = await store.getResource(board.rows.finish!);
  expect(timer.get(status)).toEqual([taskSchema.tags.Todo]);
  await startMappedTask(store, timer);
  expect(timer.get(status)).toEqual([taskSchema.tags.Doing]);
  await syncOnboardingBoard(store, me, board, [
    { id: 'timer', done: true },
    { id: 'finish', done: true },
  ]);
  expect(timer.get(status)).toEqual([taskSchema.tags.Done]);
  expect(timer.get(completedAt)).toBeTypeOf('number');
  expect(finish.get(completedAt)).toBeUndefined();
  await setDone(finish, true, store);
  await syncOnboardingBoard(store, me, board, [
    { id: 'timer', done: true },
    { id: 'finish', done: false },
  ]);
  expect(finish.get(completedAt)).toBeTypeOf('number');
  expect(resources.get(timer.subject)!.save).toHaveBeenCalledTimes(3);
});

it('does not seed on lookup or install into an account that became shared', async () => {
  const { store, drive, install } = world();
  expect(await findOnboardingBoard(store, me)).toBeUndefined();
  await drive.set(read, ['someone else']);
  await expect(install()).rejects.toThrow('personal drive');
  expect(buildTableFromSpec).not.toHaveBeenCalled();
  expect(store.newResource).not.toHaveBeenCalled();
});

const EDIT = {
  id: 'edit',
  title: 'Bewerk dit document',
  description: 'Typ iets.',
} as const;

/** A Welcome drive as `startWelcomeDrive` makes it, with its document. */
async function welcomeWorld() {
  const made = world();
  const { store, resources, drive } = made;
  const welcome = fake('welcome', { [core.properties.write]: [me] });
  const document = fake('document', { [parent]: welcome.subject });
  document.hasClasses = (cls: string) => cls === dataBrowser.classes.documentV2;
  resources.set(welcome.subject, welcome).set(document.subject, document);
  await drive.set(preferencesSchema.properties.welcomeDrive, welcome.subject);
  vi.spyOn(CollectionBuilder.prototype, 'build').mockImplementation(
    () =>
      [...resources.values()]
        .filter(r => r.get(parent) === document.subject)
        .map(r => r.subject) as never,
  );
  const write = vi.fn(async () => {});
  const install = () =>
    installWelcomeTasks(
      store,
      me,
      { drive: welcome.subject, document: document.subject },
      [EDIT, ...steps],
      write,
    );

  return { ...made, welcome, document, write, install };
}

it('puts the tasks of a new account in its Welcome document, and never fills one back in', async () => {
  const { store, resources, document, write, install, welcome } =
    await welcomeWorld();
  await install();
  expect(buildTableFromSpec).not.toHaveBeenCalled();
  expect(document.get(localId)).toBe('atomic.welcome.tasks.v1');
  const board = (await findOnboardingBoard(store, me))!;
  expect(board).toMatchObject({ table: document.subject, inDocument: true });
  expect(write).toHaveBeenCalledExactlyOnceWith(document, board.rows);
  // A document task like any other, that says which step it is.
  const timer = resources.get(board.rows.timer!)!;
  expect(timer.get(parent)).toBe(document.subject);
  expect(timer.get(dataBrowser.properties.about)).toBe(document.subject);
  expect(timer.get(localId)).toBe('atomic.onboarding.v1:timer');
  expect(timer.get(assignees)).toEqual([me]);

  resources.delete(board.rows.finish!);
  await syncOnboardingBoard(store, me, board, [
    { id: 'timer', done: true },
    { id: 'finish', done: true },
  ]);
  expect(timer.get(completedAt)).toBeTypeOf('number');
  expect((await findOnboardingBoard(store, me))!.rows.finish).toBeUndefined();

  // Shared: nothing is written there any more.
  await welcome.set(read, ['someone else']);
  await syncOnboardingBoard(store, me, board, [{ id: 'edit', done: true }]);
  expect(resources.get(board.rows.edit!)!.get(completedAt)).toBeUndefined();
});

it('refuses to add tasks when another person has access', async () => {
  const { store, welcome, document, write, install } = await welcomeWorld();
  await welcome.set(core.properties.write, [me, 'another writer']);
  await expect(install()).rejects.toThrow('no longer private');
  expect(store.newResource).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  expect(document.save).not.toHaveBeenCalled();
});

it('keeps the Tasks table of an older Welcome drive working', async () => {
  const { store, table, resources, drive } = world();
  const welcome = fake('welcome', { [core.properties.write]: [me] });
  resources.set(welcome.subject, welcome);
  await drive.set(preferencesSchema.properties.welcomeDrive, welcome.subject);
  await table.set(parent, welcome.subject);
  await table.set(localId, 'atomic.welcome.tasks.v1');
  table.hasClasses = (cls: string) => cls === dataBrowser.classes.table;
  const row = fake('old', {
    [parent]: table.subject,
    [localId]: 'atomic.onboarding.v1:timer',
    [assignees]: [me],
  });
  resources.set(row.subject, row);
  const board = (await findOnboardingBoard(store, me))!;
  expect(board).toEqual({
    table: table.subject,
    rows: { timer: row.subject },
    inDocument: false,
  });
  await syncOnboardingBoard(store, me, board, [{ id: 'timer', done: true }]);
  expect(row.get(completedAt)).toBeTypeOf('number');
});

it('resumes interrupted setup without duplicating an existing task', async () => {
  const { install, store, resources } = world();
  const create = vi.mocked(store.newResource);
  create
    .mockImplementationOnce(create.getMockImplementation()!)
    .mockRejectedValueOnce(new Error('interrupted'));
  await expect(install()).rejects.toThrow('interrupted');
  expect(await findOnboardingBoard(store, me)).toBeUndefined();
  const first = [...resources.values()].find(
    r => r.get(name) === steps[0].title,
  )!;
  const board = await install();
  expect(Object.keys(board.rows)).toHaveLength(3);
  expect(board.rows.name).toBe(first.subject);
  expect(create).toHaveBeenCalledTimes(4);
});

it('leaves moved or newly shared rows alone', async () => {
  const { install, store, resources, table } = world();
  const board = await install();
  const row = resources.get(board.rows.timer!)!;
  const pause = () =>
    syncOnboardingBoard(store, me, board, [{ id: 'timer', done: true }]);
  await row.set(parent, 'other');
  await pause();
  await row.set(parent, table.subject);
  await table.set(read, ['someone else']);
  await pause();
  expect(row.get(completedAt)).toBeUndefined();
});
