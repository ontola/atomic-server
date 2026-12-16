import { useState, useSyncExternalStore } from 'react';
import {
  isTaskActivityKey,
  randomTaskActivityKey,
  taskSchema,
  type TaskActivityEntry,
} from '@tomic/lib';
import {
  type Resource,
  useStore,
  useResource,
  useTitle,
  useCurrentAgent,
} from '@tomic/react';
import { AtomicLink } from '@tomic/resource-ui/components/AtomicLink';
import { Button } from '@tomic/ui/components/Button';
import { unknownSubject } from '@tomic/lib';
import { TaskAction } from './TaskSchedule';

export function WorkingTaskNotice(): React.JSX.Element | null {
  const store = useStore();
  const task = useSyncExternalStore(
    store.subscribeWorkingTask,
    store.getWorkingTask,
  );
  const [title] = useTitle(useResource(task ?? unknownSubject));
  if (!task) return null;

  return (
    <aside aria-label='Task work context'>
      Working on: <AtomicLink subject={task}>{title}</AtomicLink>{' '}
      <Button subtle onClick={() => store.stopTaskWork()}>
        Stop working
      </Button>
    </aside>
  );
}

export function TaskWorkActions({
  resource,
  drive,
  canWrite,
}: {
  resource: Resource;
  drive: string;
  canWrite: boolean;
}): React.JSX.Element | null {
  const store = useStore();
  const active = useSyncExternalStore(
    store.subscribeWorkingTask,
    store.getWorkingTask,
  );
  const [pending, setPending] = useState(false);
  const [agent] = useCurrentAgent();
  const [view, setView] = useState<{
    actor: string;
    entries: TaskActivityEntry[];
  }>();
  const entries = view?.actor === agent?.subject ? view?.entries : undefined;
  if (store.isUnhostedSubject(resource.subject)) return null;

  async function start() {
    setPending(true);
    try {
      // The endpoint also checks the task is locally hosted and readable.
      const initiatingAgent = store.getAgent();
      await store.getTaskActivity(resource.subject);
      if (store.getAgent() !== initiatingAgent) return;
      store.stopTaskWork();
      let key = resource.get(taskSchema.properties.activityKey);
      if (!isTaskActivityKey(key)) {
        if (!canWrite) return;
        const proposed = randomTaskActivityKey();
        await resource.set(taskSchema.properties.activityKey, proposed);
        await resource.save();
        key = resource.get(taskSchema.properties.activityKey);
      }
      if (store.getAgent() === initiatingAgent && isTaskActivityKey(key))
        store.startTaskWork(resource.subject, drive, key);
    } catch (error) {
      store.notifyError(error as Error);
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      {(canWrite ||
        isTaskActivityKey(resource.get(taskSchema.properties.activityKey))) &&
        active !== resource.subject && (
          <TaskAction
            type='button'
            disabled={pending}
            onClick={() => void start()}
          >
            Work on this task
          </TaskAction>
        )}
      <TaskAction
        type='button'
        aria-expanded={entries !== undefined}
        onClick={() => {
          if (entries) setView(undefined);
          else
            void store
              .getTaskActivity(resource.subject)
              .then(values => {
                if (agent?.subject)
                  setView({ actor: agent.subject, entries: values });
              })
              .catch(error => store.notifyError(error as Error));
        }}
      >
        Task activity
      </TaskAction>
      {entries && (
        <section aria-label='Task activity'>
          <p>
            Showing retained signed commits you can read, newest signature
            first. History may be incomplete.
          </p>
          {entries.length === 0 ? (
            <p>No retained changes.</p>
          ) : (
            <ol>
              {entries.map(entry => (
                <li key={entry.commitId}>
                  <AtomicLink subject={entry.subject}>
                    {entry.subject}
                  </AtomicLink>{' '}
                  <time
                    dateTime={new Date(entry.envelopeSignedAt).toISOString()}
                  >
                    {new Date(entry.envelopeSignedAt).toLocaleString()}
                  </time>
                </li>
              ))}
            </ol>
          )}
        </section>
      )}
    </>
  );
}
