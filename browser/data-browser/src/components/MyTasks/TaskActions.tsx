import type { Frequency } from '../../helpers/tasks/routines';
import { taskSchema, useStore, type Resource } from '@tomic/react';
import { LuUserRoundPen } from 'react-icons/lu';
import { openReassignDialog } from '../Assign/assignDialogState';
import { setDueDate } from '../../helpers/tasks/commentTask';
import { TaskAction, TaskSchedule } from './TaskSchedule';
import { TaskHistoryButton } from './TaskWork';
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
  repeat?: Frequency;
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
  repeat,
}: TaskActionsProps) {
  const store = useStore();
  const { subject } = resource;

  return (
    <>
      {(!done || repeat) && canWrite && (
        <TaskSchedule
          repeat={repeat}
          onRepeat={async next => {
            try {
              if (next)
                await resource.set(
                  taskSchema.properties.repeat,
                  [taskSchema.intervals[next]],
                  false,
                );
              else resource.remove(taskSchema.properties.repeat);
              await resource.save();
            } catch (error) {
              store.notifyError(error as Error);
            }
          }}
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
      <TaskHistoryButton title={title} resource={resource} />
    </>
  );
}
