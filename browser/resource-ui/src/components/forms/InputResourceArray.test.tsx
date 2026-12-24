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

// The search field needs a server; what it does here is give back a choice.
vi.mock('./ResourceSelector/index.js', () => ({
  ResourceSelector: ({
    value,
    setSubject,
    allowsOnly,
  }: {
    value?: string;
    setSubject: (subject: string) => void;
    allowsOnly?: string[];
  }) =>
    value ? (
      <span data-testid='chosen'>{value}</span>
    ) : (
      allowsOnly?.map(option => (
        <button key={option} onClick={() => setSubject(option)}>
          {option}
        </button>
      ))
    ),
}));

import InputResourceArray from './InputResourceArray.js';

afterEach(cleanup);

const subject = 'https://example.com/properties/status';
const classSubject = 'https://example.com/classes/task';
const options = ['todo', 'doing', 'done'].map(
  name => `https://example.com/tags/${name}`,
);

async function setup(maxItems?: number) {
  const store = new Store({ connect: false });
  const taskClass = new Resource(classSubject);
  taskClass.applyHydratedValues([
    [core.properties.isA, [core.classes.class]],
    [core.properties.shortname, 'task'],
    [
      core.properties.constraints,
      { [subject]: { enum: options, ...(maxItems && { maxItems }) } },
    ],
  ]);
  store.addResource(taskClass);

  const resource = new Resource('https://example.com/task');
  await resource.set(core.properties.isA, [classSubject], false);
  resource.loading = false;
  store.addResource(resource);

  render(
    <StoreContext.Provider value={store}>
      <ThemeProvider theme={buildTheme()}>
        <FormValidationContextProvider onValidationChange={() => undefined}>
          <InputResourceArray
            property={{
              subject,
              shortname: 'status',
              description: '',
              datatype: Datatype.RESOURCEARRAY,
              allowsOnly: options,
            }}
            resource={resource}
          />
        </FormValidationContextProvider>
      </ThemeProvider>
    </StoreContext.Provider>,
  );

  return async (option: string, expected: string[]) => {
    fireEvent.click(screen.getByTestId('input-status-add-resource'));
    fireEvent.click(screen.getByRole('button', { name: option }));
    await waitFor(() => expect(resource.get(subject)).toEqual(expected));
    expect(screen.getAllByTestId('chosen').map(e => e.textContent)).toEqual(
      expected,
    );
  };
}

it('replaces the choice in a column that takes one', async () => {
  const choose = await setup(1);
  await choose(options[0], [options[0]]);
  await choose(options[1], [options[1]]);
  await choose(options[1], [options[1]]);
});

it('drops the oldest choice at the limit, and adds where there is none', async () => {
  const two = await setup(2);
  await two(options[0], [options[0]]);
  await two(options[1], [options[0], options[1]]);
  await two(options[2], [options[1], options[2]]);
  cleanup();

  const any = await setup();
  await any(options[0], [options[0]]);
  await any(options[1], [options[0], options[1]]);
  await any(options[2], options);
});
