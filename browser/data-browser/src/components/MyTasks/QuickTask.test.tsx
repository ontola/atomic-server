// @vitest-environment jsdom
// @wc-ignore-file
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { StyleSheetManager, ThemeProvider } from 'styled-components';
import isPropValid from '@emotion/is-prop-valid';
import { buildTheme } from '../../styling';
import { QuickTask } from './QuickTask';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 27, 21));
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.useRealTimers();
});

function open(me = 'alice', routinesOnly = false) {
  const create = vi.fn().mockResolvedValue(true);
  const component = render(
    <StyleSheetManager shouldForwardProp={isPropValid}>
      <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
        <QuickTask
          me={me}
          routinesOnly={routinesOnly}
          onCreate={create}
          onClose={vi.fn()}
          placeholder='New task'
        />
      </ThemeProvider>
    </StyleSheetManager>,
  );
  const field = screen.getByRole('textbox', {
    name: routinesOnly ? 'New routine' : 'New task',
  }) as HTMLInputElement;
  const preset = () =>
    screen.getByRole('combobox', {
      name: routinesOnly ? 'Repeat' : 'Default due date',
    }) as HTMLSelectElement;
  const choose = (value: string) =>
    fireEvent.change(preset(), { target: { value } });

  const submit = async () => {
    fireEvent.change(field, { target: { value: 'Follow up' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(field.readOnly).toBe(false));
  };

  return { create, field, preset, choose, submit, unmount: component.unmount };
}

it('keeps table defaults separate from explicitly choosing no date and scopes the choice to the agent', async () => {
  const alice = open();
  await alice.submit();
  expect(alice.create).toHaveBeenLastCalledWith('Follow up', undefined);
  alice.choose('none');
  await alice.submit();
  expect(alice.create).toHaveBeenLastCalledWith('Follow up', null);
  alice.unmount();
  const bob = open('bob');
  expect(bob.preset().value).toBe('default');
  bob.unmount();
  expect(open().preset().value).toBe('none');
});

it('recalculates the next Monday after waking up in a new week', async () => {
  const { choose, submit, create, preset } = open();
  choose('next-week');
  await submit();
  expect(create).toHaveBeenLastCalledWith('Follow up', '2026-12-28');
  vi.setSystemTime(new Date(2026, 11, 28, 8));
  fireEvent.focus(window);
  await submit();
  expect(preset().value).toBe('next-week');
  expect(create).toHaveBeenLastCalledWith('Follow up', '2027-01-04');
});

it('keeps a custom date on a failed save and returns to the preset on success', async () => {
  const { choose, submit, create, preset, field } = open();
  choose('today');
  choose('custom');
  fireEvent.change(screen.getByLabelText('Due date'), {
    target: { value: '2027-01-13' },
  });
  expect(document.activeElement).toBe(field);
  create.mockResolvedValueOnce(false);
  await submit();
  expect(create).toHaveBeenLastCalledWith('Follow up', '2027-01-13');
  expect(field.value).toBe('Follow up');
  expect(preset().value).toBe('picked');
  await submit();
  expect(create).toHaveBeenLastCalledWith('Follow up', '2027-01-13');
  expect(preset().value).toBe('today');
  await submit();
  expect(create).toHaveBeenLastCalledWith('Follow up', '2026-12-27');
});

it('uses a repeat interval on the Routines tab without changing personal date preferences', async () => {
  const tasks = open();
  tasks.choose('today');
  tasks.unmount();
  const routines = open('alice', true);
  expect(routines.preset().value).toBe('weekly');
  routines.choose('quarterly');
  await routines.submit();
  expect(routines.create).toHaveBeenCalledExactlyOnceWith(
    'Follow up',
    null,
    'quarterly',
    undefined,
  );
  routines.unmount();
  expect(open().preset().value).toBe('today');
});
it('creates a weekly routine with a weekday and clears the day for the next task', async () => {
  const routines = open('alice', true);
  const weekday = screen.getByRole('combobox', {
    name: 'Day of week',
  }) as HTMLSelectElement;
  fireEvent.change(weekday, { target: { value: '2026-12-28' } });
  await routines.submit();
  expect(routines.create).toHaveBeenCalledWith(
    'Follow up',
    null,
    'weekly',
    '2026-12-28',
  );
  expect(weekday.value).toBe('');
});
