import {
  CollectionBuilder,
  perfSpan,
  StoreEvents,
  taskSchema,
  useCurrentAgent,
  useStore,
  type Store,
} from '@tomic/react';
import { useEffect, useRef, useState } from 'react';
import { useSettings } from '../helpers/AppSettings';
import { agentSpellings, isAssignedTo } from '../helpers/tasks/myTasks';

export interface MyTasksResult {
  /** Rows whose assignees name the current agent, done or not. */
  subjects: string[];
  loading: boolean;
  failed?: boolean;
  /**
   * `device`: every drive stored on this device was asked. `drive`: there is
   * no local database, so only the open drive was.
   */
  scope: 'device' | 'drive';
}

/**
 * Rows assigned to `agent`. The local database answers for every drive this
 * device stores, without a drive scope: one indexed property/value lookup per
 * spelling of the agent. Without a local database, the open drive's
 * collection answers instead.
 */
export async function findMyTasks(
  store: Store,
  agent: string,
  drive: string | undefined,
): Promise<{ subjects: string[]; scope: 'device' | 'drive' }> {
  const done = perfSpan('myTasks.query');
  const found = new Set<string>();
  let local = true;

  for (const value of agentSpellings(agent)) {
    const result = await store.queryLocalDb({
      property: taskSchema.properties.assignees,
      value,
      // The default page is small; a person's open tasks are not.
      limit: 1000,
    });

    if (!result) {
      local = false;
      break;
    }

    result.subjects.forEach(s => found.add(s));
  }

  if (!local && drive) {
    const lists = await Promise.all(
      agentSpellings(agent).map(value =>
        new CollectionBuilder(store)
          .setDrive(drive)
          .setProperty(taskSchema.properties.assignees)
          .setValue(value)
          .setPageSize(100)
          .build()
          .getAllMembers(),
      ),
    );
    lists.flat().forEach(s => found.add(s));
  }

  done({ count: found.size, local });

  return { subjects: [...found], scope: local ? 'device' : 'drive' };
}

/** The current agent's tasks, kept up to date as rows change. */
export function useMyTasks(): MyTasksResult {
  const store = useStore();
  const [agent] = useCurrentAgent();
  const { drive } = useSettings();
  const me = agent?.subject;
  const [state, setState] = useState<MyTasksResult>({
    subjects: [],
    loading: true,
    scope: 'device',
  });
  // What is listed, read by the listener below without a state update: the
  // store announces updates while components render, and a setState for
  // every one of those (even one that changes nothing) loops.
  const listed = useRef(new Set<string>());

  useEffect(() => {
    listed.current = new Set(state.subjects);
  }, [state.subjects]);

  useEffect(() => {
    if (!me) {
      setState({ subjects: [], loading: false, scope: 'device' });

      return;
    }

    let cancelled = false;

    findMyTasks(store, me, drive)
      .then(({ subjects, scope }) => {
        if (cancelled) return;

        listed.current = new Set(subjects);
        setState({ subjects, loading: false, scope });
      })
      .catch(() => {
        if (!cancelled) setState(s => ({ ...s, loading: false, failed: true }));
      });

    // A row assigned or unassigned here or by someone else, after the query.
    // Only a loaded value decides: a row that is still loading keeps its place.
    const unsubscribe = store.on(StoreEvents.ResourceUpdated, resource => {
      const assignees = resource.get(taskSchema.properties.assignees);
      const subject = resource.subject;

      const isListed = listed.current.has(subject);
      const assigned = isAssignedTo(assignees, me);

      if (assigned && !isListed) {
        listed.current.add(subject);
        setState(s =>
          s.subjects.includes(subject)
            ? s
            : { ...s, subjects: [...s.subjects, subject] },
        );
      } else if (!assigned && isListed && Array.isArray(assignees)) {
        listed.current.delete(subject);
        setState(s => ({
          ...s,
          subjects: s.subjects.filter(x => x !== subject),
        }));
      }
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [store, me, drive]);

  return state;
}
