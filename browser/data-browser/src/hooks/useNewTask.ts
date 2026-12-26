import { toast } from 'react-hot-toast';
import {
  useCurrentAgent,
  useStore,
  type TaskScheduleDraft,
} from '@tomic/react';
import { createAssignedTask } from '@tomic/table-page/TablePage/newTask';
import { useSettings } from '../helpers/AppSettings';
import { constructOpenURL } from '../helpers/navigation';
import { addToOntology, driveOntology } from './useAddToOntology';
import { useNavigateWithTransition } from './useNavigateWithTransition';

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
      const ontology = await driveOntology(store, drive);
      const row = await createAssignedTask(store, {
        drive,
        agent: me,
        name: title ?? 'New task',
        schedule,
        addToOntology: resource =>
          addToOntology(store, drive, ontology, resource),
      });

      // Inline entry already has a title. The palette opens the row to name it.
      if (title === undefined) {
        store.notifyResourceManuallyCreated(store.getResourceLoading(row));
        navigate(constructOpenURL(row));
      }

      return row;
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not add the task');

      return undefined;
    }
  };
}
