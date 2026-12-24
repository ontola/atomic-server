// @vitest-environment jsdom
// @wc-ignore-file
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { core, Datatype, Resource, Store, StoreContext } from '@tomic/react';
import { afterEach, expect, it, vi } from 'vitest';
import { buildTheme, ThemeProvider } from '../../../test/providers';
import { FormValidationContextProvider } from './formValidation/FormValidationContextProvider.js';
import InputNumber from './InputNumber.js';

afterEach(cleanup);

const subject = 'https://example.com/properties/rating';
const classSubject = 'https://example.com/classes/book';

async function setup(minimum: number, maximum: number) {
  const store = new Store({ connect: false });
  const bookClass = new Resource(classSubject);
  bookClass.applyHydratedValues([
    [core.properties.isA, [core.classes.class]],
    [core.properties.shortname, 'book'],
    [core.properties.constraints, { [subject]: { minimum, maximum } }],
  ]);
  store.addResource(bookClass);

  const resource = new Resource('https://example.com/book');
  await resource.set(core.properties.isA, [classSubject], false);
  resource.loading = false;
  store.addResource(resource);
  const onValid = vi.fn();

  render(
    <StoreContext.Provider value={store}>
      <ThemeProvider theme={buildTheme()}>
        <FormValidationContextProvider onValidationChange={onValid}>
          <InputNumber
            property={{
              subject,
              shortname: 'rating',
              description: 'Out of five',
              datatype: Datatype.INTEGER,
            }}
            resource={resource}
          />
        </FormValidationContextProvider>
      </ThemeProvider>
    </StoreContext.Provider>,
  );

  const input = screen.getByRole<HTMLInputElement>('spinbutton');

  return {
    input,
    resource,
    onValid,
    type: (value: string) => fireEvent.change(input, { target: { value } }),
  };
}

it('refuses a number outside the range of the column (#1976)', async () => {
  const { input, resource, onValid, type } = await setup(1, 5);
  expect(input.min).toBe('1');
  expect(input.max).toBe('5');

  type('4');
  await waitFor(() => expect(resource.get(subject)).toBe(4));

  for (const [typed, problem] of [
    ['6', 'Must be at most 5.'],
    ['-1', 'Must be at least 1.'],
  ]) {
    type(typed);
    fireEvent.blur(input);
    await waitFor(() => expect(screen.getByText(problem)).toBeTruthy());
    // The Save button of the form follows this.
    expect(onValid).toHaveBeenLastCalledWith(false);
    expect(resource.get(subject)).toBe(4);
    // What was typed stays, to correct.
    expect(input.value).toBe(typed);
  }

  type('5');
  await waitFor(() => expect(resource.get(subject)).toBe(5));
  expect(onValid).toHaveBeenLastCalledWith(true);
});

it('lets a number be typed whose first digits are below the minimum', async () => {
  const { input, resource, type } = await setup(10, 50);
  type('1');
  expect(input.value).toBe('1');
  type('15');
  await waitFor(() => expect(resource.get(subject)).toBe(15));
  expect(input.value).toBe('15');
});
