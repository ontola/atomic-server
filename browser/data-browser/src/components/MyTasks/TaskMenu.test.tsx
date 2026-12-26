// @vitest-environment jsdom
// @wc-ignore-file
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
} from '@testing-library/react';
import { createPortal } from 'react-dom';
import { taskSchema, type Resource } from '@tomic/react';
import type { ResourceMenuOptions } from '@tomic/resource-ui/components/ResourceContextMenu/ResourceContextMenuContext';
import { subscribeAssignDialog } from '../Assign/assignDialogState';
import { useTaskMenu } from './TaskMenu';

const me = 'did:ad:agent:me';
const open = vi.hoisted(() => vi.fn());
const history = vi.hoisted(() => ({
  show: undefined as (() => void) | undefined,
}));

vi.mock(
  '@tomic/resource-ui/components/ResourceContextMenu/ResourceContextMenuContext',
  () => ({ useResourceContextMenu: () => ({ openResourceMenu: open }) }),
);
vi.mock('../ResourceContextMenu', () => ({
  ContextMenuOptions: {
    MarkDone: 'markDone',
    Comment: 'comment',
    History: 'history',
  },
}));
vi.mock('./TaskTimerControl', () => ({
  useTaskTimerToggle: () => ({ label: 'Start task timer', toggle: vi.fn() }),
}));
vi.mock('./TaskWork', () => ({ useTaskHistory: () => history }));

beforeEach(() => {
  open.mockClear();
  history.show = undefined;
});
afterEach(cleanup);

type Row = Parameters<typeof useTaskMenu>[0];

function rowProps(row: Partial<Row>, assignees = [me]): Row {
  return {
    resource: {
      subject: 'did:ad:task',
      get: (property: string) =>
        property === taskSchema.properties.assignees ? assignees : undefined,
    } as unknown as Resource,
    me,
    title: 'Water the plants',
    done: false,
    canWrite: true,
    standIn: false,
    drive: 'did:ad:other',
    onToggleDone: vi.fn(),
    button: { current: null },
    ...row,
  };
}

function menuOf(row: Partial<Row>, assignees = [me]) {
  const props = rowProps(row, assignees);
  const { result } = renderHook(() => useTaskMenu(props));
  result.current.openMenu({} as React.MouseEvent);
  const options = open.mock.calls[0][2] as ResourceMenuOptions;

  return { options, ids: (options.items as { id: string }[]).map(i => i.id) };
}

it('leads with what a row can do, on the drive of the task', () => {
  history.show = vi.fn();
  const onToggleDone = vi.fn();
  const { options, ids } = menuOf({ onToggleDone, onSchedule: vi.fn() });

  expect(ids).toEqual(['timer', 'due', 'reassign', 'linkedEdits']);
  expect(options).toMatchObject({ drive: 'did:ad:other', readOnly: false });
  expect(options.showOnly).toBeUndefined();
  options.run!.markDone!();
  expect(onToggleDone).toHaveBeenCalledOnce();

  const requests: unknown[] = [];
  const stop = subscribeAssignDialog(request => requests.push(request));
  const reassign = options.items![2] as { onClick: () => void };
  reassign.onClick();
  stop();
  expect(requests).toEqual([
    expect.objectContaining({ subject: 'did:ad:task', drive: 'did:ad:other' }),
  ]);
});

it('offers no timer on a done task and no handoff that is not yours to make', () => {
  expect(menuOf({ done: true }).ids).toEqual(['reassign']);
  open.mockClear();
  expect(menuOf({}, ['did:ad:agent:other']).ids).toEqual(['timer']);
  open.mockClear();
  const readOnly = menuOf({ canWrite: false });
  expect(readOnly.ids).toEqual(['timer']);
  expect(readOnly.options.readOnly).toBe(true);
});

it('does not move or trash the assignment behind a comment or checklist item', () => {
  expect(menuOf({ standIn: true }).options.showOnly).toEqual([
    'markDone',
    'comment',
    'history',
  ]);
});

it('leaves a right-click in the date field that the row opened alone', () => {
  const props = rowProps({});

  function TaskRow() {
    const { openMenu } = useTaskMenu(props);

    return (
      <div onContextMenu={openMenu}>
        <span>Title</span>
        {createPortal(<input aria-label='Due date' />, document.body)}
      </div>
    );
  }

  render(<TaskRow />);
  fireEvent.contextMenu(screen.getByLabelText('Due date'));
  expect(open).not.toHaveBeenCalled();
  fireEvent.contextMenu(screen.getByText('Title'));
  expect(open).toHaveBeenCalledOnce();
});
