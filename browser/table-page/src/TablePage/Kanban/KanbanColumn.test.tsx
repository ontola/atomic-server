// @vitest-environment jsdom
// @wc-ignore-file
import { DndContext } from '@dnd-kit/core';
import { core, Resource, Store, StoreContext, taskSchema } from '@tomic/react';
import { DropdownPortalContext } from '@tomic/ui/components/Dropdown/dropdownContext';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react';
import { useRef, type ComponentProps, type ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { buildTheme, ThemeProvider } from '../../../test/providers';
import { KanbanColumn } from './KanbanColumn.js';

vi.mock('./KanbanCard.js', () => ({ KanbanCard: () => null }));
Element.prototype.scrollIntoView = () => undefined;

afterEach(cleanup);

function Portal({ children }: { children: ReactNode }) {
  const portal = useRef<HTMLDivElement>(null);

  return (
    <DropdownPortalContext value={portal}>
      {children}
      <div ref={portal} />
    </DropdownPortalContext>
  );
}

function renderColumn(props: Partial<ComponentProps<typeof KanbanColumn>>) {
  const store = new Store({ connect: false });
  const tag = new Resource(taskSchema.tags.Blocked);
  tag.applyHydratedValues([[core.properties.name, 'Blocked']]);
  store.addResource(tag);

  render(
    <StoreContext value={store}>
      <ThemeProvider theme={buildTheme()}>
        <DndContext>
          <Portal>
            <KanbanColumn
              columnId={tag.subject}
              tagSubject={tag.subject}
              cardSubjects={[]}
              fields={[]}
              rowName='Task'
              readOnly={false}
              onAddCard={() => undefined}
              onOpenCard={() => undefined}
              {...props}
            />
          </Portal>
        </DndContext>
      </ThemeProvider>
    </StoreContext>,
  );
}

async function openMenu() {
  fireEvent.click(screen.getByRole('button', { name: 'Column options' }));

  return screen.findByRole('menu');
}

const labels = (menu: HTMLElement) =>
  within(menu)
    .getAllByRole('menuitem')
    .map(item => item.textContent);

it('offers everything you can do with a column', async () => {
  const actions = {
    onMoveLeft: vi.fn(),
    onMoveRight: vi.fn(),
    onAddRight: vi.fn(),
    onDelete: vi.fn(),
  };
  const onEditingChange = vi.fn();
  const onSetDefault = vi.fn();
  renderColumn({ actions, onEditingChange, onSetDefault, isDefault: true });

  const menu = await openMenu();
  expect(labels(menu)).toEqual([
    'Rename or change color',
    'Move left',
    'Move right',
    'Add column to the right',
    'New tasks start here by default',
    'Delete column',
  ]);
  const toggle = within(menu).getByRole('menuitem', {
    name: /New tasks start here by default/,
  });
  expect(within(toggle).getByRole('img', { name: 'Current' })).toBeTruthy();
  fireEvent.click(toggle);
  expect(onSetDefault).toHaveBeenCalledWith(false);

  fireEvent.click(
    within(await openMenu()).getByRole('menuitem', { name: /^Rename/ }),
  );
  expect(onEditingChange).toHaveBeenCalledWith(true);
  fireEvent.click(
    within(await openMenu()).getByRole('menuitem', { name: 'Delete column' }),
  );
  expect(actions.onDelete).toHaveBeenCalledOnce();
});

it('leaves out what does not apply to this column', async () => {
  renderColumn({
    actions: { onMoveRight: vi.fn(), onAddRight: vi.fn() },
    onEditingChange: vi.fn(),
    onSetDefault: vi.fn(),
  });

  const menu = await openMenu();
  expect(labels(menu)).toEqual([
    'Rename or change color',
    'Move right',
    'Add column to the right',
    'New tasks start here by default',
  ]);
  expect(within(menu).queryByRole('img', { name: 'Current' })).toBeNull();
});

it('keeps only the default where the columns are not yours to change', async () => {
  renderColumn({ onSetDefault: vi.fn(), onEditingChange: vi.fn() });
  expect(labels(await openMenu())).toEqual(['New tasks start here by default']);
});

it('has no menu when read-only', () => {
  renderColumn({
    readOnly: true,
    actions: { onAddRight: vi.fn() },
    onEditingChange: vi.fn(),
    onSetDefault: vi.fn(),
  });
  expect(screen.queryByRole('button', { name: 'Column options' })).toBeNull();
});
