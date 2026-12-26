import { useEffect, useRef } from 'react';
import type { Editor } from '@tiptap/react';
import {
  core,
  dataBrowser,
  taskSchema,
  unknownSubject,
  useArray,
  useCanWrite,
  useResource,
  useStore,
  useString,
  useTitle,
} from '@tomic/react';
import { FaChevronRight, FaUser, FaUserXmark } from 'react-icons/fa6';
import { styled } from 'styled-components';
import { useTaskProgress } from '@tomic/resource-ui/hooks/useTaskDone';
import { Chip, DueDateChip, Remove } from '../../../components/DueDateChip';
import { openAssignDialog } from '../../../components/Assign/assignDialogState';
import { dueDateKey } from '../../../helpers/tasks/myTasks';
import { followDocItem } from '../../../helpers/tasks/docTask';
import { setDueDate } from '../../../helpers/tasks/commentTask';
import { onboardingTaskId } from '../../../helpers/tasks/onboardingBoard';
import { useTaskLink } from '../../../components/MyTasks/useTaskLink';
import { unassignDocItem } from './assignment';
import { docTaskHandlers, setDocTaskChecked } from './handlers';

export interface DocTaskChipProps {
  editor: Editor;
  /** The task resource of the item. */
  task: string;
}

/**
 * At the end of an assigned checklist item: who it is assigned to (pressing
 * it opens the Assign dialog to add someone), its due date (`DueDateChip`),
 * a cross that removes the assignment and a button to the task's own page.
 *
 * A practice task of the Welcome document only has the button, to do it.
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
  const [localId] = useString(resource, core.properties.localId);
  const { title } = useTaskLink(resource);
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

  const inTrash = !!resource.get(dataBrowser.properties.trashedFrom);
  const compared = useRef(false);

  useEffect(() => {
    // Only as the item appears: later on, someone else can be removing the
    // assignment, and their task may arrive before their document.
    if (!ready || !canWrite || compared.current) return;

    compared.current = true;
    // The page was left between undo and the task's way back.
    if (inTrash)
      followDocItem(store, task, true).catch(error =>
        store.notifyError(error as Error),
      );
  }, [ready, canWrite, inTrash, store, task]);

  // Not "Nobody" while the task is still being read.
  if (!ready) return null;

  // The editor shows the words of an item with `doc-task-open` as a link.
  const openButton = (
    testId: 'doc-task-open' | 'doc-task-page',
    open: () => void,
  ) => (
    <OpenButton
      type='button'
      data-testid={testId}
      data-open
      title='Open'
      aria-label={`Open ${title}`}
      onMouseDown={e => e.preventDefault()}
      onClick={open}
    >
      <FaChevronRight aria-hidden />
    </OpenButton>
  );

  // A practice task is your own: nothing to assign, only something to do.
  if (onboardingTaskId(localId))
    return openButton('doc-task-open', () =>
      docTaskHandlers(editor)?.open(task),
    );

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
          onClick={() => {
            run(unassignDocItem(editor, store, task));
            // This button is gone now. Cmd/Ctrl+Z must reach the document.
            editor.commands.focus(null, { scrollIntoView: false });
          }}
        >
          <FaUserXmark aria-hidden />
        </Remove>
      )}
      {openButton('doc-task-page', () =>
        docTaskHandlers(editor)?.openTask(task),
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

const OpenButton = styled.button`
  display: inline-flex;
  align-items: center;
  justify-content: center;
  vertical-align: middle;
  min-width: 1.75rem;
  min-height: 1.5rem;
  padding: 0;
  border: none;
  border-radius: ${p => p.theme.radius};
  background: none;
  color: ${p => p.theme.colors.textLight};
  font-size: 0.7rem;
  cursor: pointer;
  user-select: none;

  &:hover,
  &:focus-visible {
    color: ${p => p.theme.colors.main};
  }
`;

const Line = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 0.5ch;
  margin-inline-start: 0.5ch;
  user-select: none;

  /* The buttons only while the item is pointed at. */
  & :is([data-empty], [data-remove], [data-open]) {
    opacity: 0;
  }

  li:hover & :is([data-empty], [data-remove], [data-open]),
  &:focus-within :is([data-empty], [data-remove], [data-open]) {
    opacity: 1;
  }

  /* Nothing to point with: always shown, never an invisible tap target. */
  @media (hover: none) {
    & :is([data-empty], [data-remove], [data-open]) {
      opacity: 1;
    }
  }
`;
