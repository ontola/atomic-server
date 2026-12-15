import { useEffect, useRef } from 'react';
import type { Editor } from '@tiptap/react';
import {
  isResourceDone,
  taskSchema,
  unknownSubject,
  useArray,
  useNumber,
  useResource,
  useString,
  useTitle,
} from '@tomic/react';
import { FaUser } from 'react-icons/fa6';
import { styled } from 'styled-components';
import { Chip } from '../../../components/DueDateChip';
import { dueDateKey, formatDueDate } from '../../../helpers/tasks/myTasks';
import { findDocTaskItem } from '../../../helpers/tasks/docTask';
import { docTaskHandlers, FROM_TASK_META } from './handlers';

export interface DocTaskChipProps {
  editor: Editor;
  /** The task resource of the item. */
  task: string;
}

/**
 * At the end of an assigned checklist item: who it is assigned to and when
 * it is due ("Mira · 16 Dec"). Pressing it opens the picker to change or
 * remove the assignment.
 *
 * Also keeps the item's checkbox in step with the task: when the task is
 * marked done or reopened somewhere else (My tasks, another device), the
 * item here is checked or unchecked to match. The other way round (the
 * checkbox here changes the task) is the `docTasks` extension's.
 */
export function DocTaskChip({
  editor,
  task,
}: DocTaskChipProps): React.JSX.Element | null {
  const resource = useResource(task);
  const [assignees] = useArray(resource, taskSchema.properties.assignees);
  const [dueValue] = useString(resource, taskSchema.properties.dueDate);
  const [completedAt] = useNumber(resource, taskSchema.properties.completedAt);
  const [status] = useArray(resource, taskSchema.properties.status);
  const due = dueDateKey(dueValue);
  const done = isResourceDone(
    completedAt,
    status.length > 0 ? status : undefined,
  );
  const ready = !resource.loading && !resource.error;
  const seen = useRef<boolean | undefined>(undefined);

  useEffect(() => {
    // Only a change of the task (or its first known state) moves the
    // checkbox; a click on the checkbox moves the task instead.
    if (!ready || seen.current === done) return;

    seen.current = done;

    if (!editor.isEditable || editor.isDestroyed) return;

    const item = findDocTaskItem(editor.state.doc, task);

    if (!item || !!item.node.attrs.checked === done) return;

    editor.view.dispatch(
      editor.state.tr
        .setNodeMarkup(item.pos, undefined, {
          ...item.node.attrs,
          checked: done,
        })
        .setMeta(FROM_TASK_META, true)
        .setMeta('addToHistory', false),
    );
  }, [ready, done, editor, task]);

  if (resource.error) return null;

  return (
    <StyledChip
      type='button'
      data-testid='doc-task-chip'
      title='Change or remove the assignment'
      onMouseDown={e => e.preventDefault()}
      onClick={() => docTaskHandlers(editor)?.edit(task)}
    >
      <FaUser aria-hidden />
      <AssigneeNames assignees={assignees} />
      {due && (
        <>
          <span aria-hidden>·</span>
          <span data-testid='doc-task-due'>{formatDueDate(due)}</span>
        </>
      )}
    </StyledChip>
  );
}

function AssigneeNames({
  assignees,
}: {
  assignees: string[];
}): React.JSX.Element {
  const [first] = useTitle(useResource(assignees[0] ?? unknownSubject));

  if (assignees.length === 0) return <span>Nobody</span>;

  return (
    <span>
      {first}
      {assignees.length > 1 && ` +${assignees.length - 1}`}
    </span>
  );
}

const StyledChip = styled(Chip)`
  margin-inline-start: 0.5ch;
  vertical-align: baseline;
  user-select: none;
`;
