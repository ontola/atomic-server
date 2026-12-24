import {
  taskSchema,
  type JSONValue,
  type Property,
  type PropVal,
  type Resource,
} from '@tomic/react';
import { filterRowValues, readRowDefaults } from './rowDefaults.js';

const { status, assignees, repeat } = taskSchema.properties;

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
 * What a task added to a task list starts with: Todo, unless the table has its
 * own default status, and assigned to the viewer. The view's filters win over
 * both, so a list filtered on Polle makes tasks for Polle.
 */
export function taskListPresets(
  table: Resource,
  filters: readonly PropVal[],
  columns: readonly Property[],
  viewer: string | undefined,
): Record<string, JSONValue> {
  const presets: Record<string, JSONValue> = {};

  if (
    columns.some(column => column.subject === status) &&
    !readRowDefaults(table)[status]
  )
    presets[status] = [taskSchema.tags.Todo];

  if (viewer) presets[assignees] = [viewer];

  return { ...presets, ...filterRowValues(filters, columns) };
}
