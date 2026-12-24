// @wc-ignore-file
import {
  core,
  useCurrentAgent,
  useResource,
  useStore,
  useString,
} from '@tomic/react';
import { useEffect } from 'react';
import {
  onboardingTaskId,
  syncOnboardingBoard,
} from '../helpers/tasks/onboardingBoard';
import { useEditedWelcomeDocument } from '../hooks/useOnboardingProgress';

/** Finishes the "Edit the document" practice task on the first edit of the
 * document it opened. On the web the sidebar does; only this page sees the
 * edit happen in the app. */
export function EditLesson({ task }: { task: string }) {
  const store = useStore();
  const [agent] = useCurrentAgent();
  const row = useResource(task);
  const edited = useEditedWelcomeDocument(undefined, task);
  const me = agent?.subject;
  const [table] = useString(row, core.properties.parent);
  const [localId] = useString(row, core.properties.localId);
  const finished = edited && onboardingTaskId(localId) === 'edit';

  useEffect(() => {
    if (!finished || !me || !table) return;
    void syncOnboardingBoard(store, me, { table, rows: { edit: task } }, [
      { id: 'edit', done: true },
    ]).catch(e => console.warn('Could not update practice tasks', e));
  }, [finished, me, table, task, store]);

  return null;
}
