import { useCanWrite, useResource } from '@tomic/react';
import { useSettings } from '../helpers/AppSettings';
import { constructOpenURL } from '../helpers/navigation';
import { useNavigateWithTransition } from '../hooks/useNavigateWithTransition';
import { useNewTask } from '../hooks/useNewTask';

/** Create and open a named task in the active drive. This runs in the main
 * window, where the drive and the signed-in agent are authoritative. */
export function useTaskFromSearch() {
  const { drive } = useSettings();
  const canWrite = useCanWrite(useResource(drive));
  const create = useNewTask();
  const navigate = useNavigateWithTransition();
  if (!canWrite || !create) return;

  return async (query: string) => {
    const title = query.trim();
    if (!title) return;

    const row = await create(title);
    if (row) navigate(constructOpenURL(row));
  };
}
