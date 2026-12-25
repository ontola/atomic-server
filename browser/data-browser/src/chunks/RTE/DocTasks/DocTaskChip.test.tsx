// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, render, screen } from '@testing-library/react';
import type { Editor } from '@tiptap/react';
import type * as TomicReact from '@tomic/react';
import { afterEach, expect, it, vi } from 'vitest';
import { DocTaskChip } from './DocTaskChip';

const resource = { loading: true, error: undefined as Error | undefined };

vi.mock('@tomic/react', async original => ({
  ...(await original<typeof TomicReact>()),
  useStore: () => ({}),
  useResource: () => resource,
  useCanWrite: () => true,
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
vi.mock('./handlers', () => ({
  docTaskHandlers: () => undefined,
  setDocTaskChecked: () => undefined,
}));

afterEach(cleanup);

const chip = <DocTaskChip editor={{} as Editor} task='atomic:task' />;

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
