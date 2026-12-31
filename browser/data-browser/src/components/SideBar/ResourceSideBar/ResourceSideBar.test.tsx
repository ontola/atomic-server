// @vitest-environment jsdom
// @wc-ignore-file
import { DndContext, MouseSensor } from '@dnd-kit/core';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  buildTheme,
  ThemeProvider,
} from '../../../../../resource-ui/test/providers';
import { ResourceSideBar } from './ResourceSideBar';

vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useResource: (subject: string) => ({ subject, getClasses: () => ['folder'] }),
  useTitle: ({ subject }: { subject: string }) => [subject],
  useCanWrite: ({ subject }: { subject: string }) => subject !== 'Read only',
  useResources: () => new Map(),
  useStore: () => ({}),
  useChildren: (subject: string) => ({
    subjects: subject === 'Projects' ? ['Notes', 'Read only'] : [],
  }),
}));
vi.mock('../../../helpers/AppSettings', () => ({
  useSettings: () => ({
    sidebarKeyboardDndEnabled: true,
    showSidebarIcons: false,
  }),
}));
vi.mock('@chunks/Website/useWebsiteClass', () => ({
  useWebsiteClass: () => undefined,
}));
vi.mock('./FloatingActions', () => ({
  FloatingActions: () => null,
  floatingHoverStyles: '',
}));
vi.mock('../../AppBuildingSign', () => ({ AppBuildingSign: () => null }));
vi.mock('../../Presence/SidebarPresence', () => ({
  SidebarPresence: () => null,
}));

afterEach(cleanup);

function tree(keyboard = true) {
  const onDragStart = vi.fn();
  const onDragCancel = vi.fn();
  const sensors = keyboard ? undefined : [{ sensor: MouseSensor, options: {} }];
  render(
    <ThemeProvider theme={buildTheme()}>
      <DndContext
        sensors={sensors}
        onDragStart={onDragStart}
        onDragCancel={onDragCancel}
      >
        <ResourceSideBar subject='Projects' renderedHierarchy={['Drive']} />
      </DndContext>
    </ThemeProvider>,
  );

  return { onDragStart, onDragCancel };
}

it('keeps expansion, navigation and keyboard reordering separate', () => {
  const { onDragStart } = tree();
  const expand = screen.getByRole('button', { name: 'Expand folder' });
  fireEvent.keyDown(expand, { code: 'Enter' });
  expect(onDragStart).not.toHaveBeenCalled();
  fireEvent.click(expand);

  const notes = screen.getByRole('link', { name: 'Notes' });
  expect(notes.querySelector('button')).toBeNull();
  fireEvent.keyDown(notes, { code: 'Enter' });
  expect(onDragStart).not.toHaveBeenCalled();
  expect(screen.queryByTitle('Rearrange Read only')).toBeNull();
  expect(screen.getByRole('button', { name: 'Rearrange Notes' })).toBeTruthy();
});

it('restores an expanded folder when keyboard dragging is cancelled', async () => {
  const { onDragStart, onDragCancel } = tree();
  fireEvent.click(screen.getByRole('button', { name: 'Expand folder' }));
  const grip = screen.getByRole('button', { name: 'Rearrange Projects' });
  fireEvent.keyDown(grip, { code: 'Space' });
  expect(onDragStart).toHaveBeenCalledOnce();
  await waitFor(() => expect(screen.queryByText('Notes')).toBeNull());
  fireEvent.keyDown(document, { code: 'Escape' });
  expect(onDragCancel).toHaveBeenCalledOnce();
  expect(screen.getByRole('button', { name: 'Collapse folder' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Notes' })).toBeTruthy();
});

it('keeps mouse dragging on the title without adding an extra control by default', () => {
  const { onDragStart } = tree(false);
  expect(screen.queryByTitle('Rearrange Projects')).toBeNull();
  fireEvent.mouseDown(screen.getByText('Projects'), { button: 0 });
  expect(onDragStart).toHaveBeenCalledOnce();
  fireEvent.mouseUp(document);
});
