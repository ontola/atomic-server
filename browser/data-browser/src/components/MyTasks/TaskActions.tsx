import {
  taskSchema,
  useStore,
  useString,
  type Frequency,
  type Resource,
} from '@tomic/react';
import { useTaskProgress } from '@tomic/resource-ui/hooks/useTaskDone';
import { LuUserRoundPen } from 'react-icons/lu';
import { openReassignDialog } from '../Assign/assignDialogState';
import { setDueDate } from '../../helpers/tasks/commentTask';
import { setRepeat, stopRepeating } from '../../helpers/tasks/done';
import { TaskAction, TaskSchedule } from './TaskSchedule';
import { RoutineCheckIns } from './RoutineCheckIns';
import { TaskTimerButton } from './TaskTimerControl';

interface TaskDueProps {
  resource: Resource;
  me: string;
  title: string;
  today: string;
  done: boolean;
  canWrite: boolean;
  due?: string;
  repeat?: Frequency;
  /** The calendar button. */
  dueRef?: React.Ref<HTMLButtonElement>;
}

/** How far a task is and when it is due, both of which open to change. */
export function TaskDue({
  resource,
  me,
  title,
  today,
  done,
  canWrite,
  due,
  repeat,
  dueRef,
}: TaskDueProps) {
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
          dueRef={dueRef}
        />
      )}
    </>
  );
}

export function TaskActions({
  resource,
  me,
  title,
  done,
  canWrite,
  canReassign,
  driveSubject,
}: Pick<TaskDueProps, 'resource' | 'me' | 'title' | 'done' | 'canWrite'> & {
  canReassign: boolean;
  driveSubject?: string;
}) {
  const { subject } = resource;

  return (
    <>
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
    </>
  );
}

export function TaskDeadline({
  resource,
  title,
  today,
  due,
  repeat,
  dueRef,
}: Omit<TaskDueProps, 'me' | 'done' | 'canWrite'>) {
  const store = useStore();
  const [repeatOn] = useString(resource, taskSchema.properties.repeatOn);
  const { state, progress, again } = useTaskProgress(resource);

  return (
    <TaskSchedule
      triggerRef={dueRef}
      repeat={repeat}
      repeatOn={repeatOn}
      last={state?.plan?.from && progress && { due: progress.due, again }}
      onRepeat={async (next, date, from) => {
        try {
          if (next) await setRepeat(resource, next, date, from);
          else await stopRepeating(resource, store);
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
