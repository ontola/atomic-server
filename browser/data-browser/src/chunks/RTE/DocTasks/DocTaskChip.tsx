import { useEffect, useRef } from 'react';
import type { Editor } from '@tiptap/react';
import {
  taskSchema,
  unknownSubject,
  useArray,
  useCanWrite,
  useResource,
  useStore,
  useString,
  useTitle,
} from '@tomic/react';
import { FaUser, FaUserXmark } from 'react-icons/fa6';
import { styled } from 'styled-components';
import { useTaskProgress } from '@tomic/resource-ui/hooks/useTaskDone';
import { Chip, DueDateChip, Remove } from '../../../components/DueDateChip';
import { openAssignDialog } from '../../../components/Assign/assignDialogState';
import { dueDateKey } from '../../../helpers/tasks/myTasks';
import { setDueDate } from '../../../helpers/tasks/commentTask';
import { unassignDocItem } from '../../../helpers/tasks/docTask';
import { setDocTaskChecked } from './handlers';

export interface DocTaskChipProps {
  editor: Editor;
  /** The task resource of the item. */
  task: string;
}

/**
 * At the end of an assigned checklist item: who it is assigned to (pressing
 * it opens the Assign dialog to add someone), its due date (`DueDateChip`)
 * and a cross that removes the assignment.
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
  const store = useStore();
  const resource = useResource(task);
  const canWrite = useCanWrite(resource);
  const [assignees] = useArray(resource, taskSchema.properties.assignees);
  const [dueValue] = useString(resource, taskSchema.properties.dueDate);
  const due = dueDateKey(dueValue);
  const { done, state } = useTaskProgress(resource);
  // One person's progress must not tick a shared document checkbox.
  const checked = done && !state?.plan?.personal;
  const ready = !resource.loading && !resource.error;
  const seen = useRef<boolean | undefined>(undefined);

  useEffect(() => {
    // Only a change of the task (or its first known state) moves the
    // checkbox; a click on the checkbox moves the task instead.
    if (!ready || seen.current === checked) return;

    seen.current = checked;
    setDocTaskChecked(editor, task, checked);
  }, [ready, checked, editor, task]);

  if (resource.error) return null;

  const run = (action: Promise<void>) =>
    void action.catch(error => store.notifyError(error as Error));

  return (
    <Line data-testid='doc-task-chip'>
      <Chip
        type='button'
        title='Assign someone'
        disabled={!canWrite}
        onMouseDown={e => e.preventDefault()}
        onClick={() => openAssignDialog(task)}
      >
        <FaUser aria-hidden />
        <AssigneeNames assignees={assignees} />
      </Chip>
      <DueDateChip
        value={due}
        onChange={
          canWrite ? next => run(setDueDate(resource, next)) : undefined
        }
        subtleWhenEmpty
      />
      {canWrite && (
        <Remove
          type='button'
          data-remove
          aria-label='Remove assignment'
          title='Remove assignment'
          onMouseDown={e => e.preventDefault()}
          onClick={() => run(unassignDocItem(editor, resource))}
        >
          <FaUserXmark aria-hidden />
        </Remove>
      )}
    </Line>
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

const Line = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 0.5ch;
  margin-inline-start: 0.5ch;
  user-select: none;

  /* "Add date" and the cross only while the item is pointed at. */
  & [data-empty],
  & [data-remove] {
    opacity: 0;
  }

  li:hover & [data-empty],
  li:hover & [data-remove],
  &:focus-within [data-empty],
  &:focus-within [data-remove] {
    opacity: 1;
  }
`;
