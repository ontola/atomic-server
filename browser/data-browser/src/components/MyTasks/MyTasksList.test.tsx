// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from 'styled-components';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { core, taskSchema } from '@tomic/react';
import { buildTheme } from '../../styling';
import { MyTasksList, type TaskFilters } from './MyTasksList';

const ME = 'did:ad:agent:me';
const { assignees, status } = taskSchema.properties;

type Step = { id: string; done: boolean };
let steps: Step[] = [];
let tasks: { name: string; done: boolean }[] = [];
const onboardingTasks = vi.hoisted(() => vi.fn());

vi.mock('../SideBar/useGettingStarted', () => ({
  useOnboardingTasks: (enabled: boolean, query: string) => {
    onboardingTasks(enabled, query);

    return {
      progress: {},
      steps: enabled ? steps.filter(s => s.id.includes(query)) : [],
    };
  },
}));
vi.mock('../SideBar/GettingStartedPanel', () => ({
  GettingStartedTasks: (props: {
    steps: Step[];
    reveal?: boolean;
    onCollapse: () => void;
  }) => (
    <button
      data-testid='steps'
      data-reveal={!!props.reveal}
      onClick={props.onCollapse}
    >
      {props.steps.map(s => s.id).join(' ')}
    </button>
  ),
}));
vi.mock('@tomic/react', async original => ({
  ...(await original<object>()),
  useStore: () => ({}),
  useResources: (subjects: string[]) =>
    new Map(
      subjects.map(subject => {
        const task = tasks.find(t => t.name === subject)!;
        const values: Record<string, unknown> = {
          [assignees]: [ME],
          [status]: [taskSchema.tags[task.done ? 'Done' : 'Todo']],
          [core.properties.name]: task.name,
        };

        return [subject, { subject, get: (p: string) => values[p] }];
      }),
    ),
  useResource: () => ({ get: () => undefined, props: {} }),
  useTitle: () => ['Drive'],
  useCanWrite: () => true,
  useArray: () => [[]],
  useString: () => [undefined],
}));
vi.mock('./useTaskSearch', () => ({
  useTaskSearch: (assigned: { subject: string }[], query: string) =>
    assigned.filter(t => t.subject.includes(query)),
}));
vi.mock('../../hooks/useMyTasks', () => ({
  useMyTasks: () => ({
    subjects: tasks.map(t => t.name),
    loading: false,
    failed: false,
  }),
}));
vi.mock('../../hooks/useNewTask', () => ({ useNewTask: () => vi.fn() }));
vi.mock('../../hooks/useToday', () => ({ useToday: () => '2026-12-16' }));
vi.mock('../../hooks/useChatLog', () => ({ useChatLogEntry: () => ({}) }));
vi.mock('../../hooks/useOpenComment', () => ({
  useOpenComment: () => vi.fn(),
}));
vi.mock('../../hooks/useOpenDocItem', () => ({
  useOpenDocItem: () => vi.fn(),
}));
vi.mock('../../hooks/useDocItem', () => ({ useDocItem: () => undefined }));
vi.mock('../../helpers/AppSettings', () => ({
  useSettings: () => ({ drive: 'did:ad:drive' }),
}));
vi.mock('@tomic/table-page/TablePage/Issues/IssueRow', () => ({
  TASK_COMPLETION_MS: 0,
  IssueRow: ({ subject }: { subject: string }) => (
    <li data-testid='task'>{subject}</li>
  ),
}));

const onChange = vi.fn();
const show = (filters: TaskFilters = {}) =>
  render(
    <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
      <MyTasksList me={ME} filters={filters} onChange={onChange} />
    </ThemeProvider>,
  );
const badges = () =>
  ['Open', 'Done', 'All'].map(name =>
    screen
      .getByRole('button', { name: new RegExp(`^${name} \\d`) })
      .textContent?.replace(/\D/g, ''),
  );
const search = (value: string) =>
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search tasks' }), {
    target: { value },
  });

beforeEach(() => {
  vi.clearAllMocks();
  steps = [
    { id: 'name', done: true },
    { id: 'create', done: false },
    { id: 'invite', done: false },
  ];
  tasks = [
    { name: 'agenda', done: false },
    { name: 'invoice', done: true },
  ];
});
afterEach(cleanup);

it('counts the onboarding steps and lists them under their status', () => {
  show();
  expect(badges()).toEqual(['3', '2', '5']);
  expect(screen.getByTestId('steps').textContent).toBe('create invite');
  cleanup();

  show({ status: 'all' });
  expect(screen.getByTestId('steps').textContent).toBe('name create invite');
  cleanup();

  // Finished steps have no date: below the completed tasks.
  show({ status: 'done' });
  const done = screen.getByTestId('steps');
  expect(done.textContent).toBe('name');
  expect(
    screen.getByTestId('task').compareDocumentPosition(done) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
});

it('is only empty without steps of that status', () => {
  tasks = [];
  show();
  expect(screen.queryByText('No open tasks assigned to you')).toBeNull();
  cleanup();

  show({ status: 'done' });
  expect(screen.queryByText('No completed tasks')).toBeNull();
  cleanup();

  steps = steps.map(s => ({ ...s, done: true }));
  show();
  expect(screen.getByText('No open tasks assigned to you')).toBeTruthy();
  expect(screen.getByText('View completed tasks')).toBeTruthy();
});

it('searches the steps too, unfolded until they are folded again', () => {
  show();
  expect(screen.getByTestId('steps').dataset.reveal).toBe('false');
  search('inv');
  expect(badges()).toEqual(['1', '1', '2']);
  expect(screen.getByTestId('steps').textContent).toBe('invite');
  expect(screen.getByTestId('steps').dataset.reveal).toBe('true');
  fireEvent.click(screen.getByTestId('steps'));
  expect(screen.getByTestId('steps').dataset.reveal).toBe('false');
  search('zzz');
  expect(screen.getByText('No matching tasks')).toBeTruthy();
});

it('has no steps across all drives', () => {
  show({ scope: 'all' });
  expect(onboardingTasks).toHaveBeenLastCalledWith(false, '');
  expect(badges()).toEqual(['1', '1', '2']);
  expect(screen.queryByTestId('steps')).toBeNull();
});
