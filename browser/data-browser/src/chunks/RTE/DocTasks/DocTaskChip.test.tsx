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
const isRestoringDocTask = vi.hoisted(() => vi.fn(() => false));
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
  isRestoringDocTask,
}));
vi.mock('./handlers', () => ({
  docTaskHandlers: () => ({ openTask }),
  setDocTaskChecked: () => undefined,
}));

afterEach(() => {
  cleanup();
  values.clear();
  followDocItem.mockClear();
  isRestoringDocTask.mockReturnValue(false);
});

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

it('finishes an undo that was cut off by leaving the page', () => {
  resource.loading = false;
  values.set(dataBrowser.properties.trashedFrom, 'atomic:document');
  isRestoringDocTask.mockReturnValue(true);
  render(chip);

  expect(followDocItem).toHaveBeenCalledOnce();
  expect(followDocItem).toHaveBeenCalledWith(testStore, 'atomic:task', true);
});

it('leaves a task in the Trash that was put there another way', () => {
  resource.loading = false;
  values.set(dataBrowser.properties.trashedFrom, 'atomic:document');
  render(chip);

  expect(followDocItem).not.toHaveBeenCalled();
});

it('opens the task, also for someone who may only read', () => {
  resource.loading = false;
  canWrite = false;
  render(chip);
  expect(screen.queryByTitle('Remove assignment')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Open Task' }));

  expect(openTask).toHaveBeenCalledWith('atomic:task');
});
