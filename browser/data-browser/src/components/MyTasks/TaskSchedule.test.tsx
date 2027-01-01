// @vitest-environment jsdom
// @wc-ignore-file
import {
  fireEvent,
  cleanup,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { ThemeProvider } from 'styled-components';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildTheme } from '../../styling';
import { formatDueDate } from '../../helpers/tasks/myTasks';
import { DropdownContainer } from '../Dropdown/DropdownContainer';
import { TaskDateInput } from '../TaskDateInput';
import { TaskSchedule } from './TaskSchedule';

const theme = buildTheme(false, '#1b50d8');

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(cleanup);

function openCalendar(today: string, value?: string) {
  const onChange = vi.fn();
  render(
    <ThemeProvider theme={theme}>
      <DropdownContainer>
        <TaskSchedule
          title='Call'
          today={today}
          value={value}
          onChange={onChange}
        />
      </DropdownContainer>
    </ThemeProvider>,
  );
  const button = screen.getByRole('button', { name: 'Set due date for Call' });
  if (value) expect(button.textContent).toContain(formatDueDate(value));
  fireEvent.click(button);
  expect(screen.getByText('Shared due date')).toBeTruthy();

  return onChange;
}

it.each([
  ['2026-12-26', '2027-01-02'],
  ['2026-12-27', '2027-01-03'],
  ['2026-12-28', '2027-01-04'],
])('offers an undated task the same day next week from %s', (today, date) => {
  const onChange = openCalendar(today);
  expect(screen.getByText('Today')).toBeTruthy();
  expect(screen.getByText('Tomorrow')).toBeTruthy();
  expect(screen.getByText('Choose date')).toBeTruthy();
  expect(screen.queryByText(/Snooze|Remove due date/)).toBeNull();
  fireEvent.click(screen.getByText('Next week'));
  expect(onChange).toHaveBeenCalledWith(date, 'next-week');
});

it.each([
  // Overdue, due today and in the future. Oct 25 is a 25-hour day in Amsterdam.
  ['2026-12-31', '2026-12-01', 'Snooze 1 week', '2027-01-07'],
  ['2028-02-28', '2028-02-28', 'Snooze 1 day', '2028-02-29'],
  ['2026-10-22', '2026-10-25', 'Snooze 1 day', '2026-10-26'],
  ['2026-10-22', '2026-10-25', 'Snooze 1 week', '2026-11-01'],
])(
  'on %s, a deadline of %s and %s give %s',
  async (today, due, label, expected) => {
    const onChange = openCalendar(today, due);
    expect(screen.queryByText(/Today|Tomorrow|Next week/)).toBeNull();
    const option = await screen.findByRole('menuitem', {
      name: new RegExp(label),
    });
    expect(option.textContent).toContain(formatDueDate(expected));
    fireEvent.click(option);
    expect(onChange.mock.calls.map(([date]) => date)).toEqual([expected]);
  },
);

it('allows changing or clearing the same deadline', async () => {
  const onChange = openCalendar('2026-12-16', '2026-12-23');
  fireEvent.click(screen.getByText('Choose date'));
  const input = screen.getByLabelText('Due date') as HTMLInputElement;
  expect(input.value).toBe('2026-12-23');
  fireEvent.change(input, { target: { value: '2026-12-18' } });
  expect(input.isConnected).toBe(true);
  await waitFor(() =>
    expect(onChange).toHaveBeenCalledExactlyOnceWith('2026-12-18'),
  );
  fireEvent.click(
    screen.getByRole('button', { name: 'Set due date for Call' }),
  );
  fireEvent.click(screen.getByText('Remove due date'));
  expect(onChange).toHaveBeenLastCalledWith(undefined);
});

it('keeps a date that someone else set while the input was open', () => {
  const onChange = vi.fn();
  const view = (value: string) => (
    <ThemeProvider theme={theme}>
      <TaskDateInput value={value} onChange={onChange} onClose={vi.fn()} />
    </ThemeProvider>
  );
  const { rerender } = render(view('2026-12-23'));
  rerender(view('2026-12-30'));
  fireEvent.blur(screen.getByLabelText('Due date'));
  expect(onChange).not.toHaveBeenCalled();
});

it('keeps repeat options behind one entry and goes back without changing the date', () => {
  const onChange = vi.fn();
  const onRepeat = vi.fn();
  render(
    <ThemeProvider theme={theme}>
      <DropdownContainer>
        <TaskSchedule
          title='Call'
          today='2026-12-22'
          onChange={onChange}
          onRepeat={onRepeat}
        />
      </DropdownContainer>
    </ThemeProvider>,
  );
  fireEvent.click(
    screen.getByRole('button', { name: 'Set due date for Call' }),
  );
  expect(screen.queryByText('Daily')).toBeNull();
  fireEvent.click(screen.getByText('Repeat…'));
  expect(screen.getByText('Quarterly')).toBeTruthy();
  fireEvent.click(screen.getByText('Back to dates'));
  expect(screen.queryByText('Weekly')).toBeNull();
  fireEvent.click(screen.getByText('Repeat…'));
  fireEvent.click(screen.getByText('Weekly'));
  expect(onRepeat).not.toHaveBeenCalled();
  expect(screen.getByText('Day of week')).toBeTruthy();
  expect(screen.getByText('Tuesday').parentElement?.textContent).toContain(
    formatDueDate('2026-12-22'),
  );
  fireEvent.click(screen.getByText('Weekly'));
  expect(screen.getByText('Monthly')).toBeTruthy();
  fireEvent.click(screen.getByText('Weekly'));
  fireEvent.click(screen.getByText('Monday'));
  expect(onRepeat).toHaveBeenCalledExactlyOnceWith('weekly', '2026-12-28');
  expect(onChange).not.toHaveBeenCalled();
});

it.each([
  [{ due: '2026-12-22', again: false }, 'Due', true],
  [{ due: '2026-12-31', again: true }, 'Again on', false],
])(
  'offers an interval after the last time, now %o',
  async (last, label, overdue) => {
    const onRepeat = vi.fn();
    render(
      <ThemeProvider theme={theme}>
        <DropdownContainer>
          <TaskSchedule
            title='Plants'
            today='2026-12-24'
            repeat='weekly'
            last={last}
            onChange={vi.fn()}
            onRepeat={onRepeat}
          />
        </DropdownContainer>
      </ThemeProvider>,
    );
    const button = screen.getByRole('button', {
      name: 'Change repeat schedule for Plants · A week after the last time',
    });
    expect(button.textContent?.trim()).toBe(
      `${label} ${formatDueDate(last.due)}`,
    );
    expect(button.dataset.due).toBe(overdue ? 'overdue' : 'open');
    fireEvent.click(button);
    fireEvent.click(screen.getByText('Daily'));
    expect(onRepeat).toHaveBeenLastCalledWith('daily');
    fireEvent.click(button);
    fireEvent.click(screen.getByText('Weekly'));
    const option = await screen.findByRole('menuitem', {
      name: /A week after/,
    });
    expect(option.textContent).toContain('✓');
    expect(
      screen.getByText('Any day').parentElement?.textContent,
    ).not.toContain('✓');
    fireEvent.click(screen.getByText('Weekly'));
    fireEvent.click(screen.getByText('Yearly'));
    fireEvent.click(screen.getByText('A year after the last time'));
    expect(onRepeat).toHaveBeenLastCalledWith('yearly', undefined, 'last');
  },
);

it('shows the chosen weekday and allows returning to a flexible week', async () => {
  const onRepeat = vi.fn();
  render(
    <ThemeProvider theme={theme}>
      <DropdownContainer>
        <TaskSchedule
          title='Plants'
          today='2026-12-23'
          repeat='weekly'
          repeatOn='2026-12-18'
          onChange={vi.fn()}
          onRepeat={onRepeat}
        />
      </DropdownContainer>
    </ThemeProvider>,
  );
  const button = screen.getByRole('button', { name: /Change repeat schedule/ });
  expect(button.textContent).toContain('Fri');
  fireEvent.click(button);
  fireEvent.click(screen.getByText('Weekly'));
  expect(
    (await screen.findByRole('menuitem', { name: /Friday/ })).textContent,
  ).toContain('✓');
  fireEvent.click(screen.getByText('Any day'));
  expect(onRepeat).toHaveBeenCalledExactlyOnceWith('weekly');
  fireEvent.click(button);
  fireEvent.click(screen.getByText('Monthly'));
  fireEvent.click(screen.getByText('Choose date'));
  const input = screen.getByLabelText('First due date');
  fireEvent.change(input, { target: { value: '2026-12-01' } });
  expect(onRepeat).toHaveBeenCalledTimes(1);
  fireEvent.change(input, { target: { value: '2026-12-31' } });
  await waitFor(() =>
    expect(onRepeat).toHaveBeenLastCalledWith('monthly', '2026-12-31'),
  );
});

it.each(['Enter', 'Escape', 'blur'])(
  'keeps keyboard edits local until %s',
  async action => {
    const change = openCalendar('2026-12-16', '2026-12-23');
    fireEvent.click(screen.getByText('Choose date'));
    const field = screen.getByLabelText('Due date');

    for (const date of ['2026-12-24', '2026-12-25']) {
      fireEvent.keyDown(field, { key: 'ArrowUp' });
      fireEvent.change(field, { target: { value: date } });
      fireEvent.keyUp(field, { key: 'ArrowUp' });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(field.isConnected).toBe(true);
      expect(change).not.toHaveBeenCalled();
    }

    if (action === 'blur') fireEvent.blur(field);
    else fireEvent.keyDown(field, { key: action });
    expect(field.isConnected).toBe(false);
    if (action === 'Escape') expect(change).not.toHaveBeenCalled();
    else expect(change).toHaveBeenCalledExactlyOnceWith('2026-12-25');
  },
);

it.each(['Enter', 'blur'])(
  'does not save a half-typed year on %s',
  async action => {
    const change = openCalendar('2026-12-16', '2026-12-23');
    fireEvent.click(screen.getByText('Choose date'));
    const field = screen.getByLabelText('Due date');

    // WebKit reports the "20" of a year being typed as the year 0020.
    fireEvent.keyDown(field, { key: '0' });
    fireEvent.change(field, { target: { value: '0020-12-23' } });
    fireEvent.keyUp(field, { key: '0' });
    await new Promise(resolve => setTimeout(resolve, 0));

    if (action === 'blur') {
      fireEvent.blur(field);
      expect(field.isConnected).toBe(false);
    } else {
      fireEvent.keyDown(field, { key: 'Enter' });
      expect(field.isConnected).toBe(true);
      fireEvent.change(field, { target: { value: '2028-12-23' } });
      fireEvent.keyDown(field, { key: 'Enter' });
      expect(field.isConnected).toBe(false);
    }

    if (action === 'blur') expect(change).not.toHaveBeenCalled();
    else expect(change).toHaveBeenCalledExactlyOnceWith('2028-12-23');
  },
);

it('saves a day picked in a calendar that the space bar opened', async () => {
  const change = openCalendar('2026-12-16', '2026-12-23');
  fireEvent.click(screen.getByText('Choose date'));
  const field = screen.getByLabelText('Due date');

  // The calendar takes the keyup of the space that opened it.
  fireEvent.keyDown(field, { key: ' ' });
  fireEvent.change(field, { target: { value: '2026-12-29' } });
  await waitFor(() =>
    expect(change).toHaveBeenCalledExactlyOnceWith('2026-12-29'),
  );
  expect(field.isConnected).toBe(false);
});
