import { describe, expect, it, vi } from 'vitest';
import { taskSchema } from '@tomic/react';

vi.mock('@tomic/resource-ui/components/Tag/tagColours', () => ({
  tagColours: ['blue', 'red', 'green'],
}));

const { pickTaskTable, ONBOARDING_BOARD_ID, WELCOME_TASKS_ID } =
  await import('./newTask.js');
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
