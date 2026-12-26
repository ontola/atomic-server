// @vitest-environment jsdom
// @wc-ignore-file
import { ThemeProvider } from 'styled-components';
import { buildTheme } from '../../../styling';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Editor } from '@tiptap/react';
import { dataBrowser } from '@tomic/react';
import type * as TomicReact from '@tomic/react';
import { afterEach, expect, it, vi } from 'vitest';
import { DocTaskChip } from './DocTaskChip';

const openTask = vi.hoisted(() => vi.fn());
let canWrite = true;
const testStore = {};
const followDocItem = vi.hoisted(() => vi.fn(async () => undefined));
const values = new Map<string, unknown>();
const resource = {
  loading: true,
  error: undefined as Error | undefined,
  get: (property: string) => values.get(property),
};

vi.mock('@tomic/react', async original => ({
  ...(await original<typeof TomicReact>()),
  useStore: () => testStore,
  useResource: () => resource,
  useCanWrite: () => canWrite,
  useArray: () => [[]],
  useString: () => [undefined],
  useTitle: () => [''],
}));
vi.mock('../../../components/MyTasks/useTaskLink', () => ({
  useTaskLink: () => ({ title: 'Task' }),
}));
vi.mock('@tomic/resource-ui/hooks/useTaskDone', () => ({
  useTaskProgress: () => ({ done: false }),
}));
vi.mock('../../../components/DueDateChip', () => ({
  Chip: 'button',
  Remove: 'button',
  DueDateChip: () => null,
}));
vi.mock('../../../helpers/tasks/docTask', async original => ({
  ...(await original<object>()),
  followDocItem,
}));
vi.mock('./handlers', () => ({
  docTaskHandlers: () => ({ openTask }),
  setDocTaskChecked: () => undefined,
}));

afterEach(cleanup);

const chip = (
  <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
    <DocTaskChip editor={{} as Editor} task='atomic:task' />
  </ThemeProvider>
);

it('says nothing about a task that is still being read', () => {
  resource.loading = true;
  render(chip);

  expect(screen.queryByTestId('doc-task-chip')).toBeNull();
});

it('says that nobody has a task once it is read', () => {
  resource.loading = false;
  render(chip);

  expect(screen.getByTestId('doc-task-chip').textContent).toContain('Nobody');
});

it('takes a task out of the Trash that its item still points at, once', () => {
  resource.loading = false;
  render(chip).unmount();
  expect(followDocItem).not.toHaveBeenCalled();

  // The page was left between undo and the way back.
  values.set(dataBrowser.properties.trashedFrom, 'atomic:document');
  const { rerender } = render(chip);
  rerender(chip);
  expect(followDocItem).toHaveBeenCalledOnce();
  expect(followDocItem).toHaveBeenCalledWith({}, 'atomic:task', true);
  values.clear();
});

it('leaves a task that goes to the Trash while its item is shown', () => {
  followDocItem.mockClear();
  const { rerender } = render(chip);
  // Someone else removes the assignment: their document comes next.
  values.set(dataBrowser.properties.trashedFrom, 'atomic:document');
  rerender(
    <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
      <DocTaskChip editor={{} as Editor} task='atomic:task' />
    </ThemeProvider>,
  );

  expect(followDocItem).not.toHaveBeenCalled();
  values.clear();
});

it('opens the task, also for someone who may only read', () => {
  resource.loading = false;
  canWrite = false;
  render(chip);
  expect(screen.queryByTitle('Remove assignment')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Open Task' }));

  expect(openTask).toHaveBeenCalledWith('atomic:task');
});
