import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type Collection,
  CollectionBuilder,
  core,
  dataBrowser,
  type Store,
  taskSchema,
} from '@tomic/react';

vi.mock('@tomic/resource-ui/components/Tag/tagColours', () => ({
  tagColours: ['blue', 'red', 'green'],
}));

vi.mock('./createTableFromSpec.js', async original => ({
  ...(await original<typeof import('./createTableFromSpec.js')>()),
  buildTableFromSpec: vi.fn(),
}));

const { buildTableFromSpec } = await import('./createTableFromSpec.js');
const {
  createAssignedTask,
  newTaskTable,
  pickTaskTable,
  ONBOARDING_BOARD_ID,
  WELCOME_TASKS_ID,
} = await import('./newTask.js');
const { status, assignees, assignee } = taskSchema.properties;

describe('pickTaskTable', () => {
  it('keeps new work out of the practice Kanban, including during setup', () => {
    const practice = {
      table: 'tips',
      rowClass: 'c',
      properties: [status, assignees],
    };
    expect(
      pickTaskTable([
        { ...practice, localId: ONBOARDING_BOARD_ID },
        { ...practice, localId: `installation:${ONBOARDING_BOARD_ID}:setup` },
      ]),
    ).toBeUndefined();
    expect(
      pickTaskTable([{ ...practice, localId: WELCOME_TASKS_ID }])?.table,
    ).toBe('tips');
  });

  it('prefers a task table that has Assignees', () => {
    expect(
      pickTaskTable([
        { table: 'plain', rowClass: 'a', properties: ['x'] },
        { table: 'legacy', rowClass: 'b', properties: [status, assignee] },
        { table: 'tasks', rowClass: 'c', properties: [status, assignees] },
      ])?.table,
    ).toBe('tasks');
  });

  it('takes a task table without Assignees when that is all there is', () => {
    expect(
      pickTaskTable([
        { table: 'plain', rowClass: 'a', properties: ['x'] },
        { table: 'legacy', rowClass: 'b', properties: [status, assignee] },
      ])?.table,
    ).toBe('legacy');
  });

  it('finds nothing in a drive without task tables', () => {
    expect(
      pickTaskTable([{ table: 'plain', rowClass: 'a', properties: [] }]),
    ).toBeUndefined();
  });
});

it('gives a device the views of the template, on shared columns only', () => {
  const { name, viewKind, viewGroupBy, viewSortBy, viewAggregates } = {
    ...core.properties,
    ...dataBrowser.properties,
  };
  const { views } = newTaskTable();
  expect(views.map(view => [view[name], view[viewKind]])).toEqual([
    ['Board', 'kanban'],
    ['Assigned to me', 'table'],
    ['Schedule', 'calendar'],
    ['All tasks', 'table'],
  ]);
  expect(views[0][viewGroupBy]).toBe(status);
  expect(views[3][viewSortBy]).toBe(taskSchema.properties.dueDate);
  expect(views[3]).not.toHaveProperty([viewAggregates]);
});

describe('createAssignedTask', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ['2027-03-28', '2027-03-28'],
    [undefined, '2027-04-01'],
    [null, undefined],
  ])(
    'writes %s in the initial row, keeping other table defaults',
    async (dueDate, expected) => {
      vi.spyOn(CollectionBuilder.prototype, 'build').mockReturnValue({
        getAllMembers: async () => ['tasks'],
      } as Collection);
      const table = {
        [core.properties.classtype]: 'task',
        [dataBrowser.properties.tableRowDefaults]: {
          [status]: [taskSchema.tags.Todo],
          [taskSchema.properties.dueDate]: '2027-04-01',
        },
      };
      const rowClass = { [core.properties.recommends]: [status, assignees] };
      const save = vi.fn();
      const newResource = vi.fn().mockResolvedValue({ subject: 'row', save });
      const store = {
        getDrive: () => 'drive',
        getResource: async (subject: string) => {
          const values: Record<string, unknown> =
            subject === 'tasks' ? table : rowClass;

          return { get: (property: string) => values[property] };
        },
        newResource,
      } as unknown as Store;

      await createAssignedTask(store, {
        drive: 'drive',
        agent: 'me',
        name: 'Write report',
        schedule: { due: dueDate },
        addToOntology: vi.fn(),
      });

      expect(newResource).toHaveBeenCalledWith({
        parent: 'tasks',
        isA: 'task',
        propVals: expect.objectContaining({
          [core.properties.name]: 'Write report',
          [assignees]: ['me'],
          [status]: [taskSchema.tags.Todo],
        }),
      });
      const { propVals } = newResource.mock.calls[0][0];

      if (expected === undefined) {
        expect(propVals).not.toHaveProperty([taskSchema.properties.dueDate]);
      } else {
        expect(propVals[taskSchema.properties.dueDate]).toBe(expected);
      }

      expect(save).toHaveBeenCalledTimes(1);
    },
  );

  describe('in a drive without a task table', () => {
    const save = vi.fn(async () => {});
    const store = {
      getDrive: () => 'drive',
      getResource: async () => ({ get: () => undefined }),
      newResource: vi.fn(async () => ({ subject: 'row', save })),
    } as unknown as Store;

    const create = () => {
      vi.spyOn(CollectionBuilder.prototype, 'build').mockReturnValue({
        getAllMembers: async () => [],
      } as unknown as Collection);

      return createAssignedTask(store, {
        drive: 'drive',
        agent: 'me',
        name: 'Call Jan',
        addToOntology: vi.fn(),
      });
    };

    it('saves the task before the table has its views', async () => {
      vi.mocked(buildTableFromSpec).mockImplementation(
        async (_store, _spec, { onTable }) => {
          await onTable!('table', 'class');

          // The views never come: the app was closed.
          return new Promise(() => {});
        },
      );

      expect(await create()).toBe('row');
      expect(save).toHaveBeenCalledOnce();
      expect(store.newResource).toHaveBeenCalledWith(
        expect.objectContaining({ parent: 'table', isA: 'class' }),
      );
    });

    it('says so when there is no table to put it in', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.mocked(buildTableFromSpec).mockRejectedValue(new Error('no rights'));
      await expect(create()).rejects.toThrow('no rights');
    });
  });
});
