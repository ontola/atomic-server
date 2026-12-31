// @vitest-environment jsdom
// @wc-ignore-file
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { useSubtasks } from '@tomic/resource-ui/hooks/useSubtasks';
import { SubtaskCount } from '@tomic/resource-ui/components/SubtaskCount';
import { useCanWrite, type Resource } from '@tomic/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  buildTheme,
  ThemeProvider,
} from '../../../../resource-ui/test/providers';
import { addSubtask } from '../../helpers/tasks/subtasks';
import { Subtasks } from './Subtasks';

vi.mock('@tomic/resource-ui/hooks/useSubtasks', () => ({
  useSubtasks: vi.fn(),
}));
vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useStore: () => ({ notifyError: vi.fn() }),
  useCanWrite: vi.fn(() => true),
  useTitle: (r: { subject: string }) => [r.subject],
  useString: () => [undefined],
}));
vi.mock('../../helpers/tasks/subtasks', () => ({
  addSubtask: vi.fn(async () => undefined),
}));
vi.mock('./useTaskCompletion', () => ({
  useTaskCompletion: () => ({ toggle: vi.fn(), saving: false }),
}));
vi.mock('@tomic/resource-ui/components/AtomicLink', () => ({
  AtomicLink: ({ children }: React.PropsWithChildren) => (
    <span>{children}</span>
  ),
}));
vi.mock('@tomic/table-page/TablePage/TaskAssignees', () => ({
  TaskAssignees: () => null,
}));

const wrapper = ({ children }: React.PropsWithChildren) => (
  <ThemeProvider theme={buildTheme()}>{children}</ThemeProvider>
);
const task = { subject: 'atomic:task' } as Resource;

const have = (subtasks: [string, boolean][], canHave = true) =>
  vi.mocked(useSubtasks).mockReturnValue({
    subtasks: subtasks.map(([subject, done]) => ({
      resource: { subject } as Resource,
      done,
    })),
    done: subtasks.filter(([, done]) => done).length,
    canHave,
  });

beforeEach(() => {
  vi.mocked(useCanWrite).mockReturnValue(true);
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it('lists the subtasks and adds the next one with Enter, keeping the focus', async () => {
  have([
    ['Check passports', true],
    ['Pack', false],
  ]);
  render(<Subtasks resource={task} heading />, { wrapper });
  expect(screen.getByLabelText('1 of 2 subtasks done').textContent).toBe('1/2');
  expect(
    screen.getAllByRole<HTMLInputElement>('checkbox').map(box => box.checked),
  ).toEqual([true, false]);

  const input = screen.getByRole<HTMLInputElement>('textbox', {
    name: 'Add subtask',
  });
  input.focus();
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(addSubtask).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: ' Find a sitter ' } });
  await act(async () => {
    fireEvent.keyDown(input, { key: 'Enter' });
  });
  expect(addSubtask).toHaveBeenCalledWith(
    expect.anything(),
    task,
    'Find a sitter',
  );
  expect(input.value).toBe('');
  expect(document.activeElement).toBe(input);
});

it('offers nothing to add on a subtask or without write rights', () => {
  have([], false);
  const { container, rerender } = render(<Subtasks resource={task} heading />, {
    wrapper,
  });
  expect(container.innerHTML).toBe('');

  have([]);
  vi.mocked(useCanWrite).mockReturnValue(false);
  rerender(<Subtasks resource={task} />);
  expect(container.innerHTML).toBe('');

  have([['Pack', false]]);
  rerender(<Subtasks resource={task} />);
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.getByRole<HTMLInputElement>('checkbox').disabled).toBe(true);
});

it('counts only when there is something to count', () => {
  have([]);
  const toggle = vi.fn();
  const { container, rerender } = render(<SubtaskCount resource={task} />, {
    wrapper,
  });
  expect(container.innerHTML).toBe('');
  have([
    ['Check passports', true],
    ['Pack', false],
  ]);
  rerender(<SubtaskCount resource={task} expanded={false} onToggle={toggle} />);
  const button = screen.getByRole('button', { name: '1 of 2 subtasks done' });
  expect(button.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(button);
  expect(toggle).toHaveBeenCalledOnce();
});
