// @vitest-environment jsdom
// @wc-ignore-file
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import {
  core,
  Datatype,
  Resource,
  Store,
  StoreContext,
  taskSchema,
  useCanWrite,
  useResource,
} from '@tomic/react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  buildTheme,
  ThemeProvider,
} from '../../../../resource-ui/test/providers';
import TaskFields from './TaskFields';

vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useCanWrite: vi.fn(),
  useCurrentAgent: () => [{ subject: 'did:ad:agent:me' }],
}));
vi.mock('@tomic/resource-ui/components/AllProps', () => ({
  default: () => null,
}));
vi.mock('@tomic/resource-ui/components/AtomicLink', () => ({
  AtomicLink: ({ children }: React.PropsWithChildren) => (
    <span>{children}</span>
  ),
}));
vi.mock('@tomic/table-page/TablePage/TaskAssignees', () => ({
  TaskAssignees: () => null,
}));
vi.mock('./Subtasks', () => ({ Subtasks: () => null }));
vi.mock('./TaskActions', () => ({ TaskDeadline: () => null }));
vi.mock('./TaskWork', () => ({ TaskHistoryButton: () => null }));
vi.mock('./TaskTimerControl', () => ({ TaskTimerButton: () => null }));
vi.mock('./useTaskCompletion', () => ({
  useTaskCompletion: () => ({ toggle: vi.fn(), saving: false }),
}));

const { assignees } = taskSchema.properties;
const me = 'did:ad:agent:me';
const mira = 'did:ad:agent:mira';

afterEach(cleanup);

function Task() {
  return <TaskFields resource={useResource('atomic:task')} />;
}

async function open({
  assigned = [],
  canWrite = true,
  loading = false,
}: {
  assigned?: string[];
  canWrite?: boolean;
  /** Whether the Assignees property is still on its way. */
  loading?: boolean;
} = {}) {
  vi.mocked(useCanWrite).mockReturnValue(canWrite);
  const store = new Store({ serverUrl: 'https://example.com', connect: false });

  const property = new Resource(assignees);
  property.setStore(store);
  await property.set(core.properties.shortname, 'assignees', false);
  await property.set(core.properties.datatype, Datatype.RESOURCEARRAY, false);
  await property.set(core.properties.classtype, core.classes.agent, false);
  property.loading = loading;
  store.addResource(property);

  const task = new Resource('atomic:task');
  task.setStore(store);
  await task.set(core.properties.name, 'Water the plants', false);
  await task.set(assignees, assigned, false);
  const save = vi.spyOn(task, 'save').mockResolvedValue(undefined as never);
  store.addResource(task);

  render(
    <StoreContext.Provider value={store}>
      <ThemeProvider theme={buildTheme()}>
        <Task />
      </ThemeProvider>
    </StoreContext.Provider>,
  );
  expect(screen.getByTestId('task-details')).toBeTruthy();

  return { task, save };
}

const button = () => screen.queryByRole('button', { name: 'Assign to me' });

it.each([[[]], [[mira]]])(
  'assigns you with one click, next to %j',
  async assigned => {
    const { task, save } = await open({ assigned });
    fireEvent.click(button()!);
    await waitFor(() => expect(button()).toBeNull());
    expect(task.get(assignees)).toEqual([...assigned, me]);
    expect(save).toHaveBeenCalledOnce();
  },
);

it.each([
  ['you are assigned', { assigned: [mira, me] }],
  ['you cannot edit the task', { canWrite: false }],
  ['the property is still loading', { loading: true }],
])('does not offer it when %s', async (_, options) => {
  await open(options);
  expect(button()).toBeNull();
});
