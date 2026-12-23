import {
  taskSchema,
  type JSONValue,
  type PropVal,
  type Resource,
} from '@tomic/react';
import { isCalendarDate } from '@tomic/ui/helpers/dates/isCalendarDate';
import { readRowDefaults } from './rowDefaults.js';

const { status, assignees, dueDate, repeat } = taskSchema.properties;

/** Match the shared properties, regardless of tab, column title or visibility. */
export function hasTaskColumns(
  columns: readonly { subject: string }[],
): boolean {
  return (
    columns.some(
      column => column.subject === status || column.subject === repeat,
    ) && columns.some(column => column.subject === assignees)
  );
}

/**
 * New tasks inherit an exact status or date filter. Never turn arbitrary
 * predicates into writes (in particular, assigning someone via a filter).
 * The table's own defaults still apply underneath, as in Kanban and Calendar.
 */
export function taskListPresets(
  table: Resource,
  filters: readonly PropVal[],
  hasStatus = true,
): Record<string, JSONValue> {
  const presets: Record<string, JSONValue> = {};

  if (hasStatus && !readRowDefaults(table)[status])
    presets[status] = [taskSchema.tags.Todo];

  for (const { property, operator, value } of filters) {
    if (!value || (operator && operator !== 'eq')) continue;

    if (
      hasStatus &&
      property === status &&
      Object.values(taskSchema.tags).some(tag => tag === value)
    ) {
      presets[status] = [value];
    }

    if (
      property === repeat &&
      Object.values(taskSchema.intervals).some(tag => tag === value)
    )
      presets[repeat] = [value];

    if (property === dueDate && isCalendarDate(value)) presets[dueDate] = value;
  }

  return presets;
}
