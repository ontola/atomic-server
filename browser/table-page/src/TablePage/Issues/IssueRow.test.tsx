// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useCommentCount } from '@tomic/resource-ui/hooks/useCommentCount';
import { IssueRow } from './IssueRow.js';

vi.mock('@tomic/react', () => ({
  commits: { properties: { createdAt: 'createdAt' } },
  useResource: () => ({ get: () => undefined }),
  useTitle: () => ['Review'],
}));
vi.mock('@tomic/resource-ui/components/AtomicLink', () => ({
  AtomicLink: 'a',
}));
vi.mock('@tomic/resource-ui/components/Tag/index', () => ({ Tag: 'span' }));
vi.mock('@tomic/resource-ui/hooks/useCommentCount', () => ({
  useCommentCount: vi.fn(() => ({ count: 0, hasUnseen: false })),
}));
const toggleCommentsFor = vi.hoisted(() => vi.fn());
vi.mock('@tomic/resource-ui/context/RightPanelContext', () => ({
  useRightPanel: () => ({
    activePanel: 'comments',
    commentSubject: 'atomic:another',
    toggleCommentsFor,
  }),
}));

afterEach(cleanup);

const row = {
  subject: 'atomic:task',
  model: { kind: 'boolean', property: 'closed' },
  numberProp: undefined,
  readOnly: false,
} as const;

it('opens comments for the row without following its title or toggling completion', () => {
  const toggle = vi.fn();
  const parentClick = vi.fn();
  vi.mocked(useCommentCount).mockReturnValueOnce({
    count: 12,
    hasUnseen: true,
  });
  render(
    <IssueRow
      {...row}
      taskDone
      readOnly
      linkTo='atomic:document'
      onToggleClosed={toggle}
    />,
  );
  const button = screen.getByRole('button', { name: '12 comments' });
  expect(button.getAttribute('aria-expanded')).toBe('false');
  document.body.addEventListener('click', parentClick);
  fireEvent.click(button);
  document.body.removeEventListener('click', parentClick);
  expect(toggleCommentsFor).toHaveBeenCalledWith(row.subject);
  expect(parentClick).not.toHaveBeenCalled();
  expect(toggle).not.toHaveBeenCalled();
});

it('uses the task completion state independently of the issue status', () => {
  const toggle = vi.fn();
  const task = (done: boolean) => (
    <IssueRow
      {...row}
      taskDone={done}
      onToggleClosed={toggle}
      actions={<button type='button'>Reassign</button>}
    />
  );
  const { rerender } = render(task(false));
  const checkbox = screen.getByRole<HTMLInputElement>('checkbox', {
    name: 'Done Review',
  });
  expect(checkbox.checked).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Reassign' }));
  expect(toggle).not.toHaveBeenCalled();
  fireEvent.click(checkbox);
  expect(toggle).toHaveBeenCalledWith(row.subject, true);

  rerender(task(true));
  const reopen = screen.getByRole<HTMLInputElement>('checkbox', {
    name: 'Reopen Review',
  });
  expect(reopen.checked).toBe(true);
  fireEvent.click(reopen);
  expect(toggle).toHaveBeenLastCalledWith(row.subject, false);
});

it('shows a checked box during completion and ignores duplicate clicks', () => {
  const toggle = vi.fn();
  render(
    <IssueRow {...row} taskDone={false} completing onToggleClosed={toggle} />,
  );
  const checkbox = screen.getByRole<HTMLInputElement>('checkbox');
  expect(checkbox.checked).toBe(true);
  expect(checkbox.disabled).toBe(true);
  expect(checkbox.closest('li')?.hasAttribute('data-completing')).toBe(true);
  checkbox.click();
  expect(toggle).not.toHaveBeenCalled();
});

it('shows completion on read-only tasks without allowing changes', () => {
  const toggle = vi.fn();
  render(<IssueRow {...row} readOnly taskDone onToggleClosed={toggle} />);
  const checkbox = screen.getByRole<HTMLInputElement>('checkbox');
  expect(checkbox.checked).toBe(true);
  expect(checkbox.disabled).toBe(true);
  checkbox.click();
  expect(toggle).not.toHaveBeenCalled();
});

it('keeps the existing Close button on ordinary issues', () => {
  const toggle = vi.fn();
  render(<IssueRow {...row} onToggleClosed={toggle} />);
  expect(screen.queryByRole('checkbox')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Close Review' }));
  expect(toggle).toHaveBeenCalledWith(row.subject, true);
});

it('opens one menu for the row, also from its title', () => {
  const menu = vi.fn((event: React.MouseEvent) => event.stopPropagation());
  render(
    <IssueRow
      {...row}
      linkTo='atomic:document'
      taskDone
      onContextMenu={menu}
    />,
  );
  fireEvent.contextMenu(screen.getByText('Review'));
  expect(menu).toHaveBeenCalledTimes(1);
  fireEvent.contextMenu(screen.getByTestId('issue-row'));
  expect(menu).toHaveBeenCalledTimes(2);
});
