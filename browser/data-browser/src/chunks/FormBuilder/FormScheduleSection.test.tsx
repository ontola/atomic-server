// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { forms, type Resource } from '@tomic/react';
import { localCalendarDate } from '@tomic/ui/helpers/dates/calendarDate';
import { useState } from 'react';
import { ThemeProvider } from 'styled-components';
import { afterEach, expect, it, vi } from 'vitest';
import { buildTheme } from '../../styling';
import { FormScheduleSection } from './FormScheduleSection';

const changes = vi.fn();

vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useNumber: (_resource: Resource, key: string) => {
    const [value, setValue] = useState<number>();

    return [
      value,
      (next?: number) => {
        changes(key, next);
        setValue(next);
      },
    ];
  },
}));

afterEach(() => {
  cleanup();
  changes.mockClear();
});

function setup() {
  render(
    <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
      <FormScheduleSection resource={{} as Resource} />
    </ThemeProvider>,
  );
}

it.each([
  ['Opens', forms.properties.formOpenAt, '00:00'],
  ['Closes', forms.properties.formCloseAt, '23:59'],
])(
  'saves a single calendar click for %s in local time',
  async (name, property, clock) => {
    setup();
    const date = screen.getByRole('textbox', { name });
    fireEvent.keyDown(date, { key: 'ArrowDown', altKey: true });
    const calendar = await screen.findByRole('grid');
    const today = localCalendarDate();
    fireEvent.click(calendar.querySelector(`[data-date="${today}"]`)!);
    expect(changes).toHaveBeenCalledWith(
      property,
      new Date(today + 'T' + clock).getTime(),
    );
  },
);

it('preserves the clock across dates, rejects invalid dates, and clears the bound', () => {
  setup();
  const date = screen.getByRole('textbox', { name: 'Opens' });
  const time = screen.getByTestId('schedule-open-input-time');
  const open = forms.properties.formOpenAt;
  fireEvent.change(date, { target: { value: '2026-03-25' } });
  fireEvent.keyDown(date, { key: 'Enter' });
  fireEvent.change(time, { target: { value: '10:15' } });
  expect(changes).toHaveBeenLastCalledWith(
    open,
    new Date(2026, 2, 25, 10, 15).getTime(),
  );
  fireEvent.change(date, { target: { value: '2026-04-04' } });
  fireEvent.blur(date);
  expect(changes).toHaveBeenLastCalledWith(
    open,
    new Date(2026, 3, 4, 10, 15).getTime(),
  );
  fireEvent.change(date, { target: { value: '2026-04-31' } });
  fireEvent.blur(date);
  expect(screen.getByRole('alert').textContent).toBe(
    'Enter a valid date and time',
  );
  expect(changes).toHaveBeenCalledTimes(3);
  fireEvent.click(screen.getByTitle('Clear open date'));
  expect(changes).toHaveBeenLastCalledWith(open, undefined);
  expect(screen.queryByRole('alert')).toBeNull();
});
