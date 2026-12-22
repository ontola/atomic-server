// @vitest-environment jsdom
// @wc-ignore-file
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { Datatype, Resource, Store, StoreContext } from '@tomic/react';
import {
  formatDateInput,
  formatDateTimeInput,
} from '@tomic/ui/helpers/dates/dateInput';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildTheme, ThemeProvider } from '../../../test/providers';
import { FormValidationContextProvider } from './formValidation/FormValidationContextProvider.js';
import { InputDate } from './InputDate.js';
import { InputTimestamp } from './InputTimestamp.js';

afterEach(cleanup);

const subject = 'https://example.com/properties/due';

async function setup(initial?: string | number, required = false) {
  const withTime = typeof initial === 'number';
  const Field = withTime ? InputTimestamp : InputDate;
  const property = {
    subject,
    shortname: 'due',
    description: 'Due',
    datatype: withTime ? Datatype.TIMESTAMP : Datatype.DATE,
  };
  const store = new Store({ connect: false });
  const resource = new Resource('https://example.com/task');

  if (initial !== undefined) await resource.set(subject, initial, false);
  resource.loading = false;
  store.addResource(resource);
  const onValid = vi.fn();

  render(
    <StoreContext.Provider value={store}>
      <ThemeProvider theme={buildTheme()}>
        <FormValidationContextProvider onValidationChange={onValid}>
          <label htmlFor='due'>Due</label>
          <Field
            id='due'
            required={required}
            property={property}
            resource={resource}
          />
        </FormValidationContextProvider>
      </ThemeProvider>
    </StoreContext.Provider>,
  );

  const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Due' });

  return {
    input,
    resource,
    onValid,
    type: (value: string) => fireEvent.change(input, { target: { value } }),
  };
}

describe('resource date fields', () => {
  it('keeps a draft until Enter and discards the next edit on Escape', async () => {
    const { input, resource, type } = await setup('2026-03-01');
    type('2026-3-2');
    expect(resource.get(subject)).toBe('2026-03-01');
    expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(false);
    expect(resource.get(subject)).toBe('2026-03-02');
    expect(input.value).toBe(formatDateInput('2026-03-02'));

    type('2026-3-22');
    fireEvent.keyDown(input, { key: 'Escape' });
    fireEvent.blur(input);
    expect(input.value).toBe(formatDateInput('2026-03-02'));
    expect(resource.get(subject)).toBe('2026-03-02');
  });

  it('keeps the draft while tabbing to the calendar trigger', async () => {
    const { input, resource, type } = await setup('2026-03-01');
    type('2026-3-3');
    const trigger = screen.getByRole('button', { name: 'Open calendar' });
    fireEvent.blur(input, { relatedTarget: trigger });
    expect(resource.get(subject)).toBe('2026-03-01');
    fireEvent.blur(trigger);
    expect(resource.get(subject)).toBe('2026-03-03');
  });

  it('can clear the stored value from the calendar even with an invalid draft', async () => {
    const { input, resource, type } = await setup('2026-03-01');
    type('2026-03-');
    fireEvent.keyDown(input, { key: 'ArrowDown', altKey: true });
    expect(resource.get(subject)).toBe('2026-03-01');
    fireEvent.click(await screen.findByRole('button', { name: /clear/i }));
    expect(resource.get(subject)).toBeUndefined();
    expect(input.value).toBe('');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('leaves invalid text available for correction and follows external edits', async () => {
    const { input, resource, type, onValid } = await setup('2026-02-28');
    type('2026-02-29');
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.blur(input);
    expect(input.value).toBe('2026-02-29');
    expect(screen.getByRole('alert').textContent).toBe('Enter a valid date');
    expect(onValid).toHaveBeenLastCalledWith(false);
    expect(resource.get(subject)).toBe('2026-02-28');

    await act(() => resource.set(subject, '2028-02-29', false));
    expect(input.value).toBe(formatDateInput('2028-02-29'));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(onValid).toHaveBeenLastCalledWith(true);
  });

  it('reports a required field on blur and clears only an explicitly empty draft', async () => {
    const { input, resource, type, onValid } = await setup(undefined, true);
    expect(input.required).toBe(true);
    fireEvent.blur(input);
    expect(screen.getByRole('alert').textContent).toBe('Required');

    type('2026-04-04');
    expect(onValid).toHaveBeenLastCalledWith(true);
    fireEvent.blur(input);
    expect(resource.get(subject)).toBe('2026-04-04');

    type('');
    expect(resource.get(subject)).toBe('2026-04-04');
    fireEvent.blur(input);
    expect(resource.get(subject)).toBeUndefined();
    expect(onValid).toHaveBeenLastCalledWith(false);
    expect(screen.getByRole('alert').textContent).toBe('Required');
  });

  it('preserves timestamp precision until the user changes local date or time', async () => {
    const initial = new Date(2026, 8, 2, 12, 3, 5, 6).getTime();
    const { input, resource, type } = await setup(initial);
    expect(input.value).toBe(formatDateTimeInput(initial));
    fireEvent.blur(input);
    expect(resource.get(subject)).toBe(initial);

    type('');
    type(formatDateTimeInput(initial));
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(resource.get(subject)).toBe(initial);

    type('2026-09-02 25:00');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByRole('alert').textContent).toBe(
      'Enter a valid date and time',
    );
    expect(resource.get(subject)).toBe(initial);

    const next = new Date(2026, 8, 2, 0, 4).getTime();
    type(formatDateTimeInput(next));
    fireEvent.blur(input);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(resource.get(subject)).toBe(next);
  });

  it('only writes a calendar day and time together when confirmed', async () => {
    const initial = new Date(2026, 8, 2, 12, 0).getTime();
    const { input, resource } = await setup(initial);
    fireEvent.keyDown(input, { key: 'ArrowDown', altKey: true });
    const time = await screen.findByRole<HTMLInputElement>('textbox', {
      name: 'Time',
    });
    const day = document.activeElement!;
    expect(day.getAttribute('data-date')).toBe('2026-09-02');
    fireEvent.keyDown(day, { key: 'ArrowRight' });
    const nextDay = document.activeElement!;
    expect(nextDay.getAttribute('data-date')).toBe('2026-09-03');
    fireEvent.click(nextDay);
    fireEvent.keyDown(time, { key: 'ArrowUp' });
    expect(time.value).toBe('12:15');
    expect(resource.get(subject)).toBe(initial);
    fireEvent.keyDown(time, { key: 'Enter' });
    expect(resource.get(subject)).toBe(new Date(2026, 8, 3, 12, 15).getTime());
  });
});
