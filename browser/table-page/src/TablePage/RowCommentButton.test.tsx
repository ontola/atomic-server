// @vitest-environment jsdom
// @wc-ignore-file
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { core, Resource, Store, StoreContext, taskSchema } from '@tomic/react';
import { useCommentCount } from '@tomic/resource-ui/hooks/useCommentCount';
import { useContext } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { RowCommentButton } from './RowCommentButton.js';
import { TablePageContext } from './tablePageContext.js';

const toggleCommentsFor = vi.hoisted(() => vi.fn());
vi.mock('@tomic/resource-ui/context/RightPanelContext', () => ({
  useRightPanel: () => ({ toggleCommentsFor }),
}));
vi.mock('@tomic/resource-ui/hooks/useCommentCount', () => ({
  useCommentCount: vi.fn(),
}));

afterEach(cleanup);

function renderRow(count: number, assigneesVisible = false) {
  vi.mocked(useCommentCount).mockReturnValue({ count, hasUnseen: count > 0 });
  const store = new Store({ serverUrl: 'https://example.com', connect: false });
  const agent = new Resource('https://example.com/ada');
  agent.applyHydratedValues([[core.properties.name, 'Ada']]);
  store.addResource(agent);
  const row = new Resource('https://example.com/row');
  row.applyHydratedValues([[core.properties.name, 'Ordinary row']]);
  store.addResource(row);

  function Gutter() {
    const context = useContext(TablePageContext);

    return (
      <TablePageContext
        value={{
          ...context,
          assigneesVisible,
          rowSource: () => ({ kind: 'session', key: row.subject }),
        }}
      >
        <RowCommentButton rowIndex={0} />
      </TablePageContext>
    );
  }

  render(
    <StoreContext value={store}>
      <Gutter />
    </StoreContext>,
  );

  return {
    subject: row.subject,
    setAssigned: (assigned: boolean) =>
      act(async () => {
        await row.set(
          taskSchema.properties.assignees,
          assigned ? [agent.subject] : [],
          false,
        );
      }),
  };
}

it('keeps new assignments visible on ordinary rows and opens that row’s thread', async () => {
  const row = renderRow(0);
  expect(screen.getByRole('button').hasAttribute('data-persistent')).toBe(
    false,
  );
  await row.setAssigned(true);
  const button = screen.getByRole('button', { name: /Assigned to Ada/ });
  expect(button.hasAttribute('data-persistent')).toBe(true);
  expect(button.title).toContain('Ada');
  fireEvent.click(screen.getByTestId('row-assignment-button'));
  expect(toggleCommentsFor).toHaveBeenCalledWith(row.subject);
  await row.setAssigned(false);
  expect(screen.queryByTestId('row-assignment-button')).toBeNull();
  expect(screen.getByRole('button').hasAttribute('data-persistent')).toBe(
    false,
  );
});

it.each([1, 10, 123])(
  'keeps the count and unread indicator alongside the avatar (%i)',
  async count => {
    const row = renderRow(count);
    await row.setAssigned(true);
    const button = screen.getByRole('button', {
      name: `Assigned to Ada · Row comments (${count}), unread`,
    });
    expect(button.hasAttribute('data-unseen')).toBe(true);
    expect(button.querySelector('[data-agent-avatar]')).toBeTruthy();
    fireEvent.click(screen.getByText(count > 99 ? '99+' : String(count)));
    expect(toggleCommentsFor).toHaveBeenCalledWith(row.subject);
  },
);

it('keeps only the comment count when the view has a visible Assignees column', async () => {
  const row = renderRow(3, true);
  await row.setAssigned(true);
  expect(screen.queryByTestId('row-assignment-button')).toBeNull();
  expect(screen.getByRole('button').textContent).toBe('3');
});
