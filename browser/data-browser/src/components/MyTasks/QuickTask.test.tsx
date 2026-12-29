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
import type { Frequency } from '@tomic/lib';
import { buildTheme } from '../../styling';
import { DropdownContainer } from '../Dropdown/DropdownContainer';
import { QuickTask } from './QuickTask';

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.useFakeTimers({ toFake: ['Date'] });
  // A Sunday, so tomorrow is in another week.
  vi.setSystemTime(new Date(2026, 11, 27, 21));
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.useRealTimers();
});

function open(
  props: {
    me?: string;
    routinesOnly?: boolean;
    repeatFilter?: Frequency;
  } = {},
) {
  const create = vi.fn().mockResolvedValue(true);
  const close = vi.fn();
  const { unmount } = render(
    <StyleSheetManager shouldForwardProp={isPropValid}>
      <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
        <DropdownContainer>
          <QuickTask
            me='alice'
            {...props}
            onCreate={create}
            onClose={close}
            placeholder='New task'
          />
        </DropdownContainer>
      </ThemeProvider>
    </StyleSheetManager>,
  );
  const field = screen.getByRole('textbox') as HTMLInputElement;
  const picker = () => screen.getByRole('button', { name: /^(Due|Repeat)/ });

  const choose = (...labels: string[]) => {
    fireEvent.click(picker());
    // The menu comes after the picker, which can hold the same text.
    for (const label of labels)
      fireEvent.click(screen.getAllByText(label).at(-1)!);
  };

  const submit = async () => {
    fireEvent.change(field, { target: { value: 'Follow up' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Add' }).getAttribute('aria-busy'),
      ).toBeNull(),
    );

    return create.mock.lastCall;
  };

  return { create, close, field, picker, choose, submit, unmount };
}

it('leaves the date to the table until one is chosen, also after an old "No date" preference', async () => {
  localStorage.setItem('quickTask.defaultDue.alice', '"none"');
  const { submit, picker } = open();
  expect(picker().textContent).toBe('');
  expect(await submit()).toEqual(['Follow up', { due: undefined }]);
});

it('remembers a relative date per agent until it is removed', async () => {
  const first = open();
  first.choose('Today');
  await waitFor(() => expect(document.activeElement).toBe(first.field));
  first.unmount();
  const bob = open({ me: 'bob' });
  expect(bob.picker().textContent).toBe('');
  bob.unmount();
  const again = open();
  expect(again.picker().textContent).toContain('Due');
  expect(await again.submit()).toEqual(['Follow up', { due: '2026-12-27' }]);
  // A new task is never snoozed, whatever date it has.
  fireEvent.click(again.picker());
  expect(screen.queryByText(/Snooze/)).toBeNull();
  expect(screen.getByText('Tomorrow')).toBeTruthy();
  fireEvent.click(screen.getByText('Remove due date'));
  expect(await again.submit()).toEqual(['Follow up', { due: undefined }]);
  again.unmount();
  expect(open().picker().textContent).toBe('');
});

it('recalculates Next week after waking up on another day', async () => {
  const { choose, submit } = open();
  choose('Next week');
  expect(await submit()).toEqual(['Follow up', { due: '2027-01-03' }]);
  vi.setSystemTime(new Date(2026, 11, 28, 8));
  fireEvent.focus(window);
  expect(await submit()).toEqual(['Follow up', { due: '2027-01-04' }]);
});

it('keeps a specific date on a failed save and returns to the preset on success', async () => {
  const { choose, submit, create, field } = open();
  choose('Today');
  choose('Choose date');
  fireEvent.change(screen.getByLabelText('Due date'), {
    target: { value: '2027-01-13' },
  });
  fireEvent.blur(screen.getByLabelText('Due date'));
  create.mockResolvedValueOnce(false);
  const custom = ['Follow up', { due: '2027-01-13' }];
  expect(await submit()).toEqual(custom);
  expect(field.value).toBe('Follow up');
  expect(await submit()).toEqual(custom);
  expect(await submit()).toEqual(['Follow up', { due: '2026-12-27' }]);
});

it('takes the next title while the last one is saving, and gives a failed one back', async () => {
  const { create, close, field } = open();
  const saves: ((created: boolean) => void)[] = [];
  create.mockImplementation(
    () => new Promise<boolean>(resolve => saves.push(resolve)),
  );

  const add = (value: string) => {
    fireEvent.change(field, { target: { value } });
    fireEvent.submit(field.form!);
  };

  add('One');
  expect(field.value).toBe('');
  add('Two');
  fireEvent.change(field, { target: { value: 'Three' } });
  await waitFor(() => expect(saves).toHaveLength(1));
  saves[0](true);
  await waitFor(() => expect(saves).toHaveLength(2));
  expect(create.mock.calls.map(([name]) => name)).toEqual(['One', 'Two']);
  expect(field.value).toBe('Three');
  // Closing now would lose the title if this save fails.
  fireEvent.keyDown(field, { key: 'Escape' });
  expect(close).not.toHaveBeenCalled();
  saves[1](false);
  await waitFor(() => expect(field.value).toBe('Two Three'));
  fireEvent.keyDown(field, { key: 'Escape' });
  expect(close).toHaveBeenCalledOnce();
});

it.each([
  [['Daily'], { repeat: 'daily' }],
  [['Weekly', 'Any day'], { repeat: 'weekly' }],
  [['Weekly', 'Monday'], { repeat: 'weekly', repeatOn: '2026-12-28' }],
  [
    ['Weekly', 'A week after the last time'],
    { repeat: 'weekly', from: 'last' },
  ],
  [
    ['Yearly', 'A year after the last time'],
    { repeat: 'yearly', from: 'last' },
  ],
] as const)(
  'creates a task that repeats %s, for this task only',
  async (path, expected) => {
    const { choose, submit, create, picker } = open();
    choose('Today');
    choose('Repeat…', ...path);
    const label = path.at(-1)!;
    expect(picker().textContent).toContain(
      label === 'Any day' || label === 'Monday' ? 'Weekly' : label,
    );
    create.mockResolvedValueOnce(false);
    expect(await submit()).toEqual(['Follow up', expected]);
    expect(await submit()).toEqual(['Follow up', expected]);
    expect(await submit()).toEqual(['Follow up', { due: '2026-12-27' }]);
  },
);

it('picks a first date for a longer interval, and can go back to no repeat', async () => {
  const { choose, submit } = open();
  choose('Repeat…', 'Monthly', 'Choose date');
  fireEvent.change(screen.getByLabelText('First due date'), {
    target: { value: '2027-01-31' },
  });
  fireEvent.blur(screen.getByLabelText('First due date'));
  choose('Do not repeat');
  expect(await submit()).toEqual(['Follow up', { due: undefined }]);
});

it('starts a routine weekly and always repeats it, apart from the remembered date', async () => {
  const tasks = open();
  tasks.choose('Today');
  tasks.unmount();
  const { choose, submit, picker, unmount } = open({ routinesOnly: true });
  fireEvent.click(picker());
  expect(screen.queryByText('Do not repeat')).toBeNull();
  fireEvent.click(picker());
  choose('Quarterly', 'Any day');
  expect(await submit()).toEqual(['Follow up', { repeat: 'quarterly' }]);
  expect(await submit()).toEqual(['Follow up', { repeat: 'weekly' }]);
  unmount();
  expect(await open().submit()).toEqual(['Follow up', { due: '2026-12-27' }]);
});

it('keeps the interval of a filtered view, but not how it counts', async () => {
  const { choose, submit, picker } = open({
    routinesOnly: true,
    repeatFilter: 'monthly',
  });
  fireEvent.click(picker());
  expect(screen.queryByText('Weekly')).toBeNull();
  fireEvent.click(picker());
  choose('Monthly', 'A month after the last time');
  expect(await submit()).toEqual([
    'Follow up',
    { repeat: 'monthly', from: 'last' },
  ]);
});
