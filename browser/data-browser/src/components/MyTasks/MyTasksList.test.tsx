// @vitest-environment jsdom
// @wc-ignore-file
import { act, cleanup, render, screen } from '@testing-library/react';
import isPropValid from '@emotion/is-prop-valid';
import { StyleSheetManager, ThemeProvider } from 'styled-components';
import {
  mockAllIsIntersecting,
  setupIntersectionMocking,
} from 'react-intersection-observer/test-utils';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Store, StoreContext } from '@tomic/react';
import { buildTheme } from '../../styling';
import type { TaskLike } from '../../helpers/tasks/myTasks';
import { TaskList, type TaskFilters } from './MyTasksList';

vi.mock('@tomic/table-page/TablePage/Issues/IssueRow', () => ({
  IssueRow: ({ subject }: { subject: string }) => (
    <li data-testid='row'>{subject}</li>
  ),
  NARROW_TASK_ROW: '@container (max-width: 1px)',
  TASK_COMPLETION_MS: 0,
}));
vi.mock('./TaskTimerControl', () => ({
  TaskTimerButton: () => null,
  useTaskTimer: () => undefined,
}));
vi.mock('./TaskMenu', () => ({ useTaskMenu: () => ({}) }));
vi.mock('./useTaskLink', () => ({ useTaskLink: () => ({ title: 'Task' }) }));

const theme = buildTheme(false, '#1b50d8');
const store = new Store();

beforeEach(() => setupIntersectionMocking(vi.fn));
afterEach(cleanup);

const task = (due: string | undefined, i: number): TaskLike => ({
  subject: `did:ad:${due ?? 'none'}-${i}`,
  due,
  status: undefined,
});

const list = (
  tasks: TaskLike[],
  status?: TaskFilters['status'],
  term?: string,
) => (
  <StoreContext.Provider value={store}>
    <ThemeProvider theme={theme}>
      <StyleSheetManager
        shouldForwardProp={(prop, target) =>
          typeof target !== 'string' || isPropValid(prop)
        }
      >
        <TaskList
          tasks={tasks}
          pending={false}
          status={status}
          changeStatus={vi.fn()}
          search={{ term: term ?? '', clear: vi.fn() }}
        />
      </StyleSheetManager>
    </ThemeProvider>
  </StoreContext.Provider>
);

const reachEnd = () => act(() => mockAllIsIntersecting(true));
const rows = () => screen.queryAllByTestId('row').length;
const heading = (name: string) =>
  screen.queryByRole('region', { name })?.querySelector('h2, h3, header, div')
    ?.textContent;

it('adds rows in batches, and starts small again in another view', () => {
  const tasks = Array.from({ length: 120 }, (_, i) => task(undefined, i));
  const { rerender } = render(list(tasks));
  expect(rows()).toBe(50);
  expect(heading('No date')).toContain('120');

  reachEnd();
  expect(rows()).toBe(100);
  reachEnd();
  expect(rows()).toBe(120);
  expect(screen.queryByTestId('more-tasks')).toBeNull();

  rerender(list(tasks, 'all'));
  expect(rows()).toBe(50);
  reachEnd();
  expect(rows()).toBe(100);
  rerender(list(tasks, 'all', 'task'));
  expect(rows()).toBe(50);
});

it('counts the limit across groups', () => {
  const tasks = [
    ...Array.from({ length: 30 }, (_, i) => task('2020-01-01', i)),
    ...Array.from({ length: 30 }, (_, i) => task('2999-01-01', i)),
    task(undefined, 0),
  ];
  render(list(tasks));
  expect(rows()).toBe(50);
  expect(heading('Later')).toContain('30');
  expect(heading('No date')).toBeUndefined();

  reachEnd();
  expect(rows()).toBe(61);
  expect(heading('No date')).toContain('1');
});
