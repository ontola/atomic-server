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

const {
  createAssignedTask,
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
});
