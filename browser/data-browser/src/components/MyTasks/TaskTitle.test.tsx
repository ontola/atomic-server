// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  core,
  Resource,
  Store,
  StoreContext,
  useCanWrite,
  useResource,
} from '@tomic/react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  buildTheme,
  ThemeProvider,
} from '../../../../resource-ui/test/providers';
import { TaskTitle } from './TaskTitle';

const toggle = vi.fn();

vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useCanWrite: vi.fn(),
  useCurrentAgent: () => [{ subject: 'did:ad:agent:me' }],
}));
vi.mock('./useTaskCompletion', () => ({
  useTaskCompletion: () => ({ toggle, saving: false }),
}));

afterEach(cleanup);

function Title() {
  return (
    <TaskTitle resource={useResource('atomic:task')}>
      <h1>Water the plants</h1>
    </TaskTitle>
  );
}

async function open(canWrite: boolean) {
  vi.mocked(useCanWrite).mockReturnValue(canWrite);
  const store = new Store({ serverUrl: 'https://example.com', connect: false });
  const task = new Resource('atomic:task');
  task.setStore(store);
  await task.set(core.properties.name, 'Water the plants', false);
  store.addResource(task);
  render(
    <StoreContext value={store}>
      <ThemeProvider theme={buildTheme()}>
        <Title />
      </ThemeProvider>
    </StoreContext>,
  );

  return screen.getByRole<HTMLInputElement>('checkbox', {
    name: 'Done Water the plants',
  });
}

it('completes the task with the circle before its title', async () => {
  fireEvent.click(await open(true));
  expect(toggle).toHaveBeenCalledWith(true);
});

it('only shows the state to someone who cannot edit the task', async () => {
  expect((await open(false)).disabled).toBe(true);
});
