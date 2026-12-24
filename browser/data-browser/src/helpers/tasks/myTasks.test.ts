import { describe, expect, it } from 'vitest';
import { taskSchema } from '@tomic/react';
import {
  agentSpellings,
  dueDateKey,
  dueGroup,
  groupTasks,
  isAssignedTo,
  textSnippet,
} from './myTasks';

// Thursday 10 December 2026, local time.
const today = new Date(2026, 11, 10, 15, 30);
const { Todo, Doing, Done } = taskSchema.tags;

it('keeps explicitly skipped tasks out of open and completed counts', () => {
  const { open, done } = groupTasks(
    [{ subject: 'x', skipped: true, due: undefined, status: undefined }],
    today,
  );
  expect(open).toEqual([]);
  expect(done).toEqual([]);
});

describe('dueGroup', () => {
  it.each([
    ['2026-12-09', 'overdue'],
    ['2025-01-01', 'overdue'],
    ['2026-12-10', 'today'],
    ['2026-12-11', 'thisWeek'],
    // Weeks start on Monday, so Sunday is the last day of this week.
    ['2026-12-13', 'thisWeek'],
    ['2026-12-14', 'later'],
    [undefined, 'noDate'],
    ['', 'noDate'],
    ['next week', 'noDate'],
  ])('%s is %s', (due, group) => {
    expect(dueGroup(due, today)).toBe(group);
  });

  it('reads a date with a time part by its day', () => {
    expect(dueDateKey('2026-12-10T09:00:00Z')).toBe('2026-12-10');
  });

  it('on a Sunday, only today is this week', () => {
    const sunday = new Date(2026, 11, 13, 9);
    expect(dueGroup('2026-12-13', sunday)).toBe('today');
    expect(dueGroup('2026-12-14', sunday)).toBe('later');
  });
});

describe('groupTasks', () => {
  it('moves old demos behind undated practice tasks without moving personal tasks', () => {
    const row = (
      subject: string,
      createdAt: number,
      onboardingStep?: string,
    ) => ({
      subject,
      createdAt,
      onboardingStep,
      due: undefined,
      status: [Todo],
    });
    const tasks = [
      row('renamed', 1, 'timer'),
      row('personal', 2),
      row('check', 3, 'finish'),
      row('drive', 4, 'name'),
      row('another', 5),
      row('make', 6, 'create'),
    ];
    const { open } = groupTasks(tasks, today);

    expect(open[0].tasks.map(t => t.subject)).toEqual([
      'drive',
      'personal',
      'make',
      'renamed',
      'another',
      'check',
    ]);
    expect(tasks[0].subject).toBe('renamed');
  });

  it('keeps dated and completed practice tasks in their usual order', () => {
    const dated = { due: '2026-12-10', status: [Todo] };
    const completed = { due: undefined, status: [Done] };
    const { open, done } = groupTasks(
      [
        { ...dated, subject: 'a', onboardingStep: 'timer', createdAt: 1 },
        { ...dated, subject: 'b', onboardingStep: 'name', createdAt: 2 },
        {
          ...completed,
          subject: 'c',
          onboardingStep: 'finish',
          completedAt: 3,
        },
        {
          ...completed,
          subject: 'd',
          onboardingStep: 'create',
          completedAt: 2,
        },
      ],
      today,
    );

    expect(open[0].tasks.map(t => t.subject)).toEqual(['a', 'b']);
    expect(done.map(t => t.subject)).toEqual(['c', 'd']);
  });

  it('separates done tasks, orders the groups and sorts by due date', () => {
    const { open: groups, done } = groupTasks(
      [
        { subject: 'later', due: '2027-02-01', status: [Todo] },
        { subject: 'done', due: '2026-12-01', status: [Done] },
        { subject: 'latest', due: undefined, status: [Done], completedAt: 4 },
        // The status decides: a stale stamp does not hide a reopened task.
        {
          subject: 'reopened',
          due: undefined,
          status: [Doing],
          completedAt: 1,
        },
        // Without a status, completed-at marks it done.
        {
          subject: 'message-done',
          due: undefined,
          status: undefined,
          completedAt: 1,
        },
        { subject: 'none-new', due: undefined, status: [Todo], createdAt: 2 },
        { subject: 'none-old', due: undefined, status: [Todo], createdAt: 1 },
        { subject: 'overdue-b', due: '2026-12-08', status: [Doing] },
        { subject: 'overdue-a', due: '2026-12-02', status: undefined },
        { subject: 'today', due: '2026-12-10', status: [Todo] },
      ],
      today,
    );

    expect(done.map(t => t.subject)).toEqual([
      'latest',
      'message-done',
      'done',
    ]);
    expect(groups.map(g => g.group)).toEqual([
      'overdue',
      'today',
      'later',
      'noDate',
    ]);
    expect(groups[0].tasks.map(t => t.subject)).toEqual([
      'overdue-a',
      'overdue-b',
    ]);
    expect(groups[3].tasks.map(t => t.subject)).toEqual([
      'reopened',
      'none-old',
      'none-new',
    ]);
  });
});

describe('isAssignedTo', () => {
  it('matches an agent in the assignees', () => {
    expect(
      isAssignedTo(['did:ad:agent:a', 'did:ad:agent:b'], 'did:ad:agent:b'),
    ).toBe(true);
    expect(isAssignedTo('did:ad:agent:b', 'did:ad:agent:b')).toBe(false);
    expect(isAssignedTo(undefined, 'did:ad:agent:b')).toBe(false);
  });

  it('matches either spelling of the agent scheme', () => {
    expect(isAssignedTo(['did:ad:agent:x'], 'atomic:agent:x')).toBe(true);
    expect(agentSpellings('atomic:agent:x').sort()).toEqual([
      'atomic:agent:x',
      'did:ad:agent:x',
    ]);
  });
});

describe('textSnippet', () => {
  it('makes one plain line of a message', () => {
    expect(textSnippet('**Can you** check\n\nthe `invoice`?')).toBe(
      'Can you check the invoice?',
    );
  });

  it('shows a mention as @name', () => {
    expect(
      textSnippet(
        '[@ id="did:ad:agent:m" label="Michiel &quot;M&quot;"] please check',
      ),
    ).toBe('@Michiel "M" please check');
  });

  it('shortens long text and skips empty text', () => {
    expect(textSnippet('a'.repeat(100), 10)).toBe(`${'a'.repeat(9)}…`);
    expect(textSnippet('  ')).toBeUndefined();
    expect(textSnippet(undefined)).toBeUndefined();
  });
});
