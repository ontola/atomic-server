// @wc-ignore-file
import {
  Datatype,
  Resource,
  dataBrowser,
  taskSchema,
  type Property,
} from '@tomic/react';
import { expect, it } from 'vitest';
import { taskListPresets } from './taskList.js';

const { dueDate, status, assignees, repeat } = taskSchema.properties;
const { Todo, Doing, Blocked } = taskSchema.tags;
const ME = 'atomic:agent:viewer';
const POLLE = 'atomic:agent:polle';

const column = (subject: string, datatype: Datatype) =>
  ({ subject, datatype }) as Property;
const chores = [
  column(assignees, Datatype.RESOURCEARRAY),
  column(repeat, Datatype.RESOURCEARRAY),
];
const tasks = [
  ...chores,
  column(status, Datatype.RESOURCEARRAY),
  column(dueDate, Datatype.DATE),
];

it('falls back to Todo while leaving table defaults intact', () => {
  const table = new Resource('https://example.com/table');
  expect(taskListPresets(table, [], tasks, ME)).toEqual({
    [status]: [Todo],
    [assignees]: [ME],
  });
  table.applyHydratedValues([
    [dataBrowser.properties.tableRowDefaults, { [status]: [Doing] }],
  ]);
  expect(taskListPresets(table, [], tasks, ME)).toEqual({ [assignees]: [ME] });
  expect(
    taskListPresets(
      table,
      [
        { property: status, operator: 'eq', value: Blocked },
        { property: dueDate, value: '2026-12-18' },
      ],
      tasks,
      ME,
    ),
  ).toEqual({
    [status]: [Blocked],
    [dueDate]: '2026-12-18',
    [assignees]: [ME],
  });
});

it('assigns the person the list is filtered on instead of the viewer', () => {
  const table = new Resource('https://example.com/table');
  expect(
    taskListPresets(
      table,
      [
        { property: assignees, value: POLLE },
        { property: dueDate, operator: 'lt', value: '2026-12-18' },
      ],
      tasks,
      ME,
    ),
  ).toEqual({ [status]: [Todo], [assignees]: [POLLE] });
});

it('keeps household rows status-free', () => {
  const table = new Resource('https://example.com/table');
  const { monthly } = taskSchema.intervals;
  expect(
    taskListPresets(
      table,
      [
        { property: repeat, value: monthly },
        { property: status, value: Doing },
      ],
      chores,
      undefined,
    ),
  ).toEqual({ [repeat]: [monthly] });
});
