import { describe, expect, it } from 'vitest';
import { taskSchema } from '@tomic/lib';
import { isTaskRow } from './useTaskDone.js';
import { SHOWN_ELSEWHERE_PROPS } from '../helpers/hiddenProperties.js';

const props = taskSchema.properties;

describe('task row details', () => {
  it('recognizes task tables and chores even before a row has a status or a schedule', () => {
    expect(isTaskRow([props.status, props.body], undefined)).toBe(true);
    expect(isTaskRow([props.repeat, props.assignees], undefined)).toBe(true);
    expect(isTaskRow([], [taskSchema.tags.Todo])).toBe(true);
  });

  it('keeps ordinary assignments and unrelated workflow tags in their own views', () => {
    expect(isTaskRow([props.assignees, props.dueDate], undefined)).toBe(false);
    expect(isTaskRow([], ['https://example.com/done'])).toBe(false);
  });

  it('never sends the internal list of check-ins to the normal property editor', () => {
    expect(SHOWN_ELSEWHERE_PROPS).toContain(props.routineLog);
  });
});
