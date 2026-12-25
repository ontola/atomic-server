// @wc-ignore-file
import {
  core,
  useCurrentAgent,
  useResource,
  useStore,
  useString,
} from '@tomic/react';
import { useEffect, useState } from 'react';
import { WELCOME_TASKS_ID } from '@tomic/table-page/TablePage/newTask';
import {
  ONBOARDING_BOARD_ID,
  onboardingTaskId,
  syncOnboardingBoard,
} from '../helpers/tasks/onboardingBoard';
import { useEditedWelcomeDocument } from '../hooks/useOnboardingProgress';

/** Finishes the "Edit this document" practice task on the first edit of the
 * document it is about, opened by that task or as the Welcome document it is
 * in. On the web the sidebar does; only this page sees the edit happen in the
 * app. */
export function EditLesson({
  document,
  task: opened,
}: {
  document: string;
  task?: string;
}) {
  const store = useStore();
  const [agent] = useCurrentAgent();
  const page = useResource(document);
  const [drive] = useString(page, core.properties.parent);
  const isWelcome = page.get(core.properties.localId) === WELCOME_TASKS_ID;
  const [listed, setListed] = useState<string>();
  const task = listed ?? opened;

  useEffect(() => {
    if (!isWelcome || !drive) return;
    void store
      .findByLocalId(drive, document, `${ONBOARDING_BOARD_ID}:edit`)
      .then(found => setListed(found?.subject))
      .catch(e => console.warn('Could not look up practice tasks', e));
  }, [store, isWelcome, drive, document]);

  const row = useResource(task);
  const edited = useEditedWelcomeDocument(task);
  const me = agent?.subject;
  const [table] = useString(row, core.properties.parent);
  const [localId] = useString(row, core.properties.localId);
  const finished = edited && onboardingTaskId(localId) === 'edit';

  useEffect(() => {
    if (!finished || !me || !table || !task) return;
    void syncOnboardingBoard(store, me, { table, rows: { edit: task } }, [
      { id: 'edit', done: true },
    ]).catch(e => console.warn('Could not update practice tasks', e));
  }, [finished, me, table, task, store]);

  return null;
}
