// @wc-ignore-file
import { Resource, dataBrowser, taskSchema } from '@tomic/react';
import { expect, it } from 'vitest';
import { taskListPresets } from './taskList.js';

const { dueDate, status, assignees } = taskSchema.properties;
const { Todo, Doing, Blocked } = taskSchema.tags;

it('falls back to Todo while leaving table defaults intact', () => {
  const table = new Resource('https://example.com/table');
  expect(taskListPresets(table, [])).toEqual({ [status]: [Todo] });
  table.applyHydratedValues([
    [dataBrowser.properties.tableRowDefaults, { [status]: [Doing] }],
  ]);
  expect(taskListPresets(table, [])).toEqual({});
  expect(
    taskListPresets(table, [
      { property: status, operator: 'eq', value: Blocked },
      { property: dueDate, value: '2026-12-18' },
    ]),
  ).toEqual({ [status]: [Blocked], [dueDate]: '2026-12-18' });
});

it('does not assign other people or write arbitrary filter values to new tasks', () => {
  const table = new Resource('https://example.com/table');
  expect(
    taskListPresets(table, [
      { property: status, value: 'unknown tag' },
      { property: assignees, value: 'atomic:agent:example' },
      { property: dueDate, operator: 'lt', value: '2026-12-18' },
    ]),
  ).toEqual({ [status]: [Todo] });
});

it('keeps household rows status-free and only inherits known exact intervals', () => {
  const table = new Resource('https://example.com/table');
  const property = taskSchema.properties.repeat;
  const value = taskSchema.intervals.monthly;
  expect(taskListPresets(table, [{ property, value }], false)).toEqual({
    [property]: [value],
  });
  expect(
    taskListPresets(table, [{ property, value: 'unknown' }], false),
  ).toEqual({});
  expect(
    taskListPresets(table, [{ property, value, operator: 'contains' }], false),
  ).toEqual({});
});
