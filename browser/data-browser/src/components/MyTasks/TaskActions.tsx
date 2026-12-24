import {
  taskSchema,
  useStore,
  useString,
  type Frequency,
  type Resource,
} from '@tomic/react';
import { LuUserRoundPen } from 'react-icons/lu';
import { openReassignDialog } from '../Assign/assignDialogState';
import { setDueDate } from '../../helpers/tasks/commentTask';
import { stopRepeating } from '../../helpers/tasks/done';
import { TaskAction, TaskSchedule } from './TaskSchedule';
import { RoutineCheckIns } from './RoutineCheckIns';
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
  const { subject } = resource;

  return (
    <>
      <RoutineCheckIns
        resource={resource}
        me={me}
        title={title}
        today={today}
        canWrite={canWrite}
      />
      {(!done || repeat) && canWrite && (
        <TaskDeadline
          resource={resource}
          title={title}
          today={today}
          due={due}
          repeat={repeat}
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

export function TaskDeadline({
  resource,
  title,
  today,
  due,
  repeat,
}: Pick<TaskActionsProps, 'resource' | 'title' | 'today' | 'due' | 'repeat'>) {
  const store = useStore();
  const [repeatOn] = useString(resource, taskSchema.properties.repeatOn);

  return (
    <TaskSchedule
      repeat={repeat}
      repeatOn={repeatOn}
      onRepeat={async (next, date) => {
        try {
          if (!next) return await stopRepeating(resource, store);

          if (next !== repeat)
            await resource.set(
              taskSchema.properties.repeat,
              [taskSchema.intervals[next]],
              false,
            );

          if (date) {
            await resource.set(taskSchema.properties.repeatOn, date, false);
          } else if (resource.get(taskSchema.properties.repeatOn)) {
            resource.remove(taskSchema.properties.repeatOn);
          }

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
  );
}
