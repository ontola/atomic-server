import type { MouseEvent, RefObject } from 'react';
import {
  FaCalendarDays,
  FaClockRotateLeft,
  FaPause,
  FaPlay,
  FaUserPen,
} from 'react-icons/fa6';
import { taskSchema, type Resource } from '@tomic/react';
import type { DropdownItem } from '@tomic/ui/components/Dropdown/index';
import { useResourceContextMenu } from '@tomic/resource-ui/components/ResourceContextMenu/ResourceContextMenuContext';
import { addIf } from '@tomic/resource-ui/helpers/addIf';
import { ContextMenuOptions } from '../ResourceContextMenu';
import { openReassignDialog } from '../Assign/assignDialogState';
import { isAssignedTo } from '../../helpers/tasks/myTasks';
import { useTaskTimerToggle } from './TaskTimerControl';
import { useTaskHistory } from './TaskWork';

/**
 * A comment or checklist item keeps pointing at its assignment. In the Trash
 * or under another parent, that would still show there as assigned but be gone
 * from My tasks, so those actions stay with the comment or document itself.
 */
const STAND_IN_ACTIONS: string[] = [
  ContextMenuOptions.MarkDone,
  ContextMenuOptions.Comment,
  ContextMenuOptions.History,
];

interface TaskMenuProps {
  resource: Resource;
  me?: string;
  title: string;
  done: boolean;
  canWrite: boolean;
  /** Stands for a comment or a checklist item. */
  standIn: boolean;
  drive?: string;
  onToggleDone: () => void;
  /** Opens the due date choices, where they can be changed. */
  onSchedule?: () => void;
  button: RefObject<HTMLButtonElement | null>;
}

/** The menu of a row in a task list: what its buttons do and did, then the
 * actions of any resource. Render `dialog` in the row, it outlives the menu. */
export function useTaskMenu({
  resource,
  me,
  title,
  done,
  canWrite,
  standIn,
  drive,
  onToggleDone,
  onSchedule,
  button,
}: TaskMenuProps) {
  const { subject } = resource;
  const { openResourceMenu } = useResourceContextMenu();
  const timer = useTaskTimerToggle(me, resource, title);
  const history = useTaskHistory(resource, title, button);
  const assigned =
    !!me && isAssignedTo(resource.get(taskSchema.properties.assignees), me);

  const openMenu = (event: MouseEvent) => {
    // A right-click in what the row opened (a portal) bubbles to it too.
    if (
      event.type === 'contextmenu' &&
      !event.currentTarget.contains(event.target as Node)
    )
      return;

    const items: DropdownItem[] = [
      ...addIf(!!me && !done, {
        id: 'timer',
        label: timer.label,
        icon: timer.running ? <FaPause /> : <FaPlay />,
        disabled: timer.disabled,
        onClick: timer.toggle,
      }),
      ...addIf(!!onSchedule, {
        id: 'due',
        label: 'Due date…',
        icon: <FaCalendarDays />,
        onClick: () => onSchedule?.(),
      }),
      ...addIf(canWrite && assigned, {
        id: 'reassign',
        label: 'Reassign',
        icon: <FaUserPen />,
        onClick: () => openReassignDialog(subject, me!, drive),
      }),
      ...addIf(!!history.show, {
        id: 'linkedEdits',
        label: 'View linked edits',
        icon: <FaClockRotateLeft />,
        onClick: () => history.show?.(),
      }),
    ];

    openResourceMenu(subject, event, {
      drive,
      items,
      readOnly: !canWrite,
      run: { [ContextMenuOptions.MarkDone]: onToggleDone },
      showOnly: standIn ? STAND_IN_ACTIONS : undefined,
    });
  };

  return { openMenu, dialog: history.dialog };
}
