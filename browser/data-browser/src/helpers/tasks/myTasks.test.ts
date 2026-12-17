import { describe, expect, it } from 'vitest';
import { taskSchema } from '@tomic/react';
import {
  agentSpellings,
  dueDateKey,
  dueGroup,
  groupTasks,
  isAssignedTo,
  localDateKey,
  textSnippet,
} from './myTasks';

// Thursday 10 December 2026, local time.
const today = new Date(2026, 11, 10, 15, 30);
const { Todo, Doing, Done } = taskSchema.tags;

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

describe('localDateKey', () => {
  it('pads month and day', () => {
    expect(localDateKey(new Date(2026, 0, 5))).toBe('2026-01-05');
  });
});

describe('groupTasks', () => {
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
