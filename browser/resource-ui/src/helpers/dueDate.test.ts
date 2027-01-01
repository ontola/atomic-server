import { expect, it } from 'vitest';
import { formatDueDate } from './dueDate';

const now = new Date(2026, 11, 31);

it('leaves out the year of a date in this year', () => {
  expect(formatDueDate('2026-03-31', now)).not.toContain('2026');
});

it('shows the year of a date in another year', () => {
  expect(formatDueDate('2028-03-31', now)).toContain('2028');
  expect(formatDueDate('2025-03-31', now)).toContain('2025');
});
