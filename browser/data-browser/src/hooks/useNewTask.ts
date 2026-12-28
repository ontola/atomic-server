import { toast } from 'react-hot-toast';
import {
  nativeHostOf,
  randomUUID,
  scheduleValues,
  useCurrentAgent,
  useStore,
  type Store,
  type TaskScheduleDraft,
} from '@tomic/react';
import {
  createAssignedTask,
  newTaskTable,
  TaskTableArrivingError,
} from '@tomic/table-page/TablePage/newTask';
import { useSettings } from '../helpers/AppSettings';
import { constructOpenURL } from '../helpers/navigation';
import {
  addToOntology,
  driveOntology,
} from '@tomic/resource-ui/helpers/addToOntology';
import { useNavigateWithTransition } from './useNavigateWithTransition';

async function createInPage(
  store: Store,
  drive: string,
  agent: string,
  name: string,
  schedule?: TaskScheduleDraft,
): Promise<string> {
  const ontology = await driveOntology(store, drive);

  return createAssignedTask(store, {
    drive,
    agent,
    name,
    schedule,
    addToOntology: resource => addToOntology(store, drive, ontology, resource),
  });
}

/**
 * In the native app the device saves the task itself, in one step. The page
 * takes many seconds there to make a first task table, and a task that is not
 * saved yet is gone when the app closes. Undefined when the page has to add it:
 * in a browser, for a repeat that counts from the last time, and when the
 * device does not hold the class of every table.
 */
export async function addTaskOnDevice(
  store: Store,
  drive: string,
  name: string,
  schedule: TaskScheduleDraft = {},
): Promise<string | undefined> {
  const device = nativeHostOf(store);
  if (!device || schedule.from) return;

  const row = await device.addTask(
    drive,
    name,
    randomUUID(),
    scheduleValues(schedule),
    newTaskTable(),
  );
  if (!row) return;

  // The lists on this page hear about a new row through the store. The task is
  // saved by now: an error here would have the person add it again.
  try {
    const loroBytes = await device.getLoroSnapshot(row);
    if (loroBytes)
      store.applyIncoming({
        subject: row,
        loroBytes,
        source: 'peer-sync',
        forceNotify: true,
      });
  } catch (e) {
    console.error('Could not show the new task yet', e);
  }

  return row;
}

/** @param inDrive The drive the task goes in; the open drive by default. */
export function useNewTask(inDrive?: string) {
  const navigate = useNavigateWithTransition();
  const { drive: openDrive } = useSettings();
  const drive = inDrive ?? openDrive;
  const store = useStore();
  const [agent] = useCurrentAgent();
  const me = agent?.subject;

  // In the drive's task table (made from the Project tasks template when
  // there is none), assigned to me, then opened to name it.
  if (!me || !drive) return;

  return async (title?: string, schedule?: TaskScheduleDraft) => {
    try {
      const name = title ?? 'New task';
      const row =
        (await addTaskOnDevice(store, drive, name, schedule)) ??
        (await createInPage(store, drive, me, name, schedule));

      // Inline entry already has a title. The palette opens the row to name it.
      if (title === undefined) {
        store.notifyResourceManuallyCreated(store.getResourceLoading(row));
        navigate(constructOpenURL(row));
      }

      return row;
    } catch (e) {
      if (e instanceof TaskTableArrivingError) {
        toast.error(
          'Not added yet: a table of this drive is still arriving on this device. Try again in a moment.',
        );

        return undefined;
      }

      toast.error(e instanceof Error ? e.message : 'Could not add the task');

      return undefined;
    }
  };
}
