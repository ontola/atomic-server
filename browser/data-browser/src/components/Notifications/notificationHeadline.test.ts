import { describe, expect, it } from 'vitest';
import { notificationHeadline } from './notificationHeadline';

it('names who shared what', () => {
  expect(notificationHeadline('access-granted', 'Joep', 'Household')).toBe(
    'Joep shared Household with you',
  );
});

describe('notificationHeadline for assignments', () => {
  it('names a row, a comment and a document item', () => {
    expect(notificationHeadline('assigned', 'Bert', 'Budget')).toBe(
      'Bert assigned Budget to you',
    );
    expect(notificationHeadline('assigned', 'Bert', 'Budget', 1, true)).toBe(
      'Bert assigned you a comment on Budget',
    );
    expect(
      notificationHeadline('assigned', 'Bert', 'Plan', 1, false, true),
    ).toBe('Bert assigned you something in Plan');
  });
});
