// @vitest-environment jsdom
// @wc-ignore-file
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import isPropValid from '@emotion/is-prop-valid';
import { StyleSheetManager, ThemeProvider } from 'styled-components';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildTheme } from '../../styling';
import { type DueGroup, formatDueDate } from '../../helpers/tasks/myTasks';
import { TaskGroupCreate } from './TaskGroupCreate';

const theme = buildTheme(false, '#1b50d8');
beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function openForm(group: DueGroup, today: string) {
  const create = vi.fn().mockResolvedValue(true);
  render(
    <ThemeProvider theme={theme}>
      <StyleSheetManager shouldForwardProp={isPropValid}>
        <TaskGroupCreate group={group} today={today} onCreate={create} />
      </StyleSheetManager>
    </ThemeProvider>,
  );
  const trigger = screen.getByRole('button');
  fireEvent.click(trigger);
  const input = screen.getByRole('textbox', { name: 'New task' });
  const add = screen.getByRole('button', { name: 'Add' });

  return { create, trigger, input, add };
}

it.each([
  ['overdue', '2027-01-01', '2026-12-31'],
  ['today', '2026-12-17', '2026-12-17'],
  ['thisWeek', '2026-12-17', '2026-12-18'],
  ['thisWeek', '2026-10-24', '2026-10-25'],
  ['thisWeek', '2028-02-28', '2028-02-29'],
  ['later', '2026-10-25', '2026-10-26'],
  ['later', '2026-12-28', '2027-01-04'],
  ['noDate', '2026-12-17', undefined],
] as const)(
  'shows and saves the %s preset on %s',
  async (group, today, expected) => {
    const { create, input, add } = openForm(group, today);
    expect(document.activeElement).toBe(input);

    if (expected) {
      expect(screen.getByText(`Due ${formatDueDate(expected)}`)).toBeTruthy();
    } else {
      expect(screen.getByText('Add date')).toBeTruthy();
    }

    fireEvent.change(input, { target: { value: '  Read draft  ' } });
    fireEvent.click(add);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(create).toHaveBeenCalledExactlyOnceWith('Read draft', expected);
  },
);

it('keeps the edited date and title when saving fails, and retries', async () => {
  const { create, input, add } = openForm('noDate', '2026-12-17');
  create.mockRejectedValueOnce(new Error('Offline'));
  fireEvent.change(input, { target: { value: 'Walk' } });
  fireEvent.click(screen.getByText('Add date'));
  fireEvent.change(screen.getByLabelText('Due date'), {
    target: { value: '2026-12-18' },
  });
  fireEvent.click(add);
  await screen.findByRole('alert');
  expect(screen.getByDisplayValue('Walk')).toBe(input);
  fireEvent.click(add);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(create).toHaveBeenCalledTimes(2);
  expect(create).toHaveBeenLastCalledWith('Walk', '2026-12-18');
});

it('blocks blank tasks and forgets cancelled changes', async () => {
  const { create, trigger, input, add } = openForm('today', '2026-12-17');
  fireEvent.change(input, { target: { value: '  ' } });
  expect(add.hasAttribute('disabled')).toBe(true);
  fireEvent.change(input, { target: { value: 'Walk' } });
  fireEvent.click(screen.getByLabelText('Remove due date'));
  fireEvent.keyDown(input, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(create).not.toHaveBeenCalled();
  fireEvent.click(trigger);
  expect(screen.getByDisplayValue('')).toBeTruthy();
  expect(screen.getByText(`Due ${formatDueDate('2026-12-17')}`)).toBeTruthy();
});
