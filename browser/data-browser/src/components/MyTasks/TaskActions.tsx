import { useStore, type Resource } from '@tomic/react';
import { LuUserRoundPen } from 'react-icons/lu';
import { openReassignDialog } from '../Assign/assignDialogState';
import { setDueDate } from '../../helpers/tasks/commentTask';
import { TaskAction, TaskSchedule } from './TaskSchedule';
import { TaskWorkActions } from './TaskWork';
import { TaskTimerButton } from './TaskTimerControl';

interface TaskActionsProps {
  resource: Resource;
  me: string;
  title: string;
  today: string;
  done: boolean;
  canWrite: boolean;
  canReassign?: boolean;
  driveSubject?: string;
  due?: string;
}

export function TaskActions({
  resource,
  me,
  title,
  today,
  done,
  canWrite,
  canReassign = true,
  driveSubject,
  due,
}: TaskActionsProps) {
  const store = useStore();
  const { subject } = resource;

  return (
    <>
      {!done && canWrite && (
        <TaskSchedule
          today={today}
          title={title}
          value={due}
          onChange={date =>
            void setDueDate(resource, date).catch(error =>
              store.notifyError(error as Error),
            )
          }
        />
      )}
      {canWrite && canReassign && (
        <TaskAction
          type='button'
          aria-haspopup='dialog'
          title='Reassign'
          aria-label={`Reassign ${title}`}
          onClick={() => openReassignDialog(subject, me, driveSubject)}
        >
          <LuUserRoundPen aria-hidden />
        </TaskAction>
      )}
      {!done && <TaskTimerButton resource={resource} me={me} title={title} />}
      {driveSubject && (
        <TaskWorkActions
          title={title}
          resource={resource}
          canWrite={canWrite}
          drive={driveSubject}
        />
      )}
    </>
  );
}
