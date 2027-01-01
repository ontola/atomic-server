// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, render, screen } from '@testing-library/react';
import type { PropsWithChildren } from 'react';
import { ThemeProvider } from 'styled-components';
import { afterEach, expect, it, vi } from 'vitest';
import { buildTheme } from '../../styling';
import { TasksPanel } from './TasksPanel';

const state = vi.hoisted(() => ({
  tasks: [] as { subject: string }[],
  pending: false,
  loadNotice: undefined as unknown,
}));

const loadNotice = {
  issues: [
    {
      key: 'slow',
      summary: 'Couldn’t load tasks from Work',
      reason: 'The request timed out',
    },
  ],
  retry: () => undefined,
  busy: false,
};

vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useStore: () => ({}),
  useCurrentAgent: () => [{ subject: 'did:ad:agent:me' }],
  useCanWrite: () => true,
  useResource: (subject: string) => ({ subject }),
}));
vi.mock('../../hooks/useTaskScope', () => ({ useTaskScope: () => ['all'] }));
vi.mock('../MyTasks/useAssignedTasks', () => ({
  useAssignedTasks: () => state,
}));
vi.mock('../MyTasks/TaskTimerControl', () => ({
  TaskTimerButton: () => null,
  useTaskTimer: () => undefined,
}));
vi.mock('../MyTasks/useTaskLink', () => ({
  useTaskLink: ({ subject }: { subject: string }) => ({
    title: `Task ${subject}`,
    path: '/',
  }),
}));
vi.mock('./SideBarPanel', async importOriginal => ({
  ...(await importOriginal<typeof import('./SideBarPanel')>()),
  SideBarPanel: ({ children }: PropsWithChildren) => <div>{children}</div>,
}));
vi.mock('./SideBarMenuItem', () => ({
  SideBarMenuItemLink: ({ children }: PropsWithChildren) => (
    <span>{children}</span>
  ),
  SideBarMenuRow: ({ children }: PropsWithChildren) => <div>{children}</div>,
}));

const show = (next: Partial<typeof state>) => {
  Object.assign(
    state,
    { tasks: [], pending: false, loadNotice: undefined },
    next,
  );
  render(
    <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
      <TasksPanel onItemClick={() => undefined} />
    </ThemeProvider>,
  );
};

afterEach(cleanup);

it('shows the tasks it has and nothing about a failed drive', () => {
  show({ tasks: [{ subject: 'a' }], loadNotice });
  expect(screen.getByText('Task a')).toBeTruthy();
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.queryByText(/load/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
});

it('says in one line that loading failed when there are no tasks', () => {
  show({ loadNotice, pending: true });
  expect(screen.getByRole('status').textContent).toBe(
    'Could not load all tasks',
  );
  expect(screen.queryByRole('button')).toBeNull();
});

it('only says there are no tasks once they all loaded', () => {
  show({ pending: true });
  expect(screen.getByLabelText('Loading tasks')).toBeTruthy();
  expect(screen.queryByRole('status')).toBeNull();
  cleanup();
  show({});
  expect(screen.getByRole('status').textContent).toBe(
    'No open tasks assigned to you',
  );
});
