import {
  APPEND_RIGHT,
  core,
  type Resource,
  type Right,
  type Store,
  urls,
  RightType,
  useStore,
} from '@tomic/react';
import { useState, useEffect } from 'react';
import type { MergedRight } from './useRights';

export const useInheritedRights = (resource: Resource): MergedRight[] => {
  const store = useStore();
  const [inheritedRights, setInheritedRights] = useState<MergedRight[]>([]);

  useEffect(() => {
    let cancelled = false;

    Promise.all([
      resource.getRights(),
      inheritedAppend(store, resource).catch(() => []),
    ]).then(([allRights, append]) => {
      if (cancelled) return;

      const rights = allRights
        .filter(r => r.setIn !== resource.subject)
        // Make sure the public agent is always the top of the list
        .toSorted(a => {
          return a.for === urls.instances.publicAgent ? -1 : 1;
        });

      setInheritedRights(toMergedRights(rights, append));
    });

    return () => {
      cancelled = true;
    };
  }, [resource, store]);

  return inheritedRights;
};

type AppendRight = Pick<Right, 'for' | 'setIn'>;

/** Who may add below a parent. `Resource.getRights` has read and write only. */
async function inheritedAppend(
  store: Store,
  resource: Resource,
): Promise<AppendRight[]> {
  const rights: AppendRight[] = [];
  const seen = new Set([resource.subject]);
  let parent = resource.get(core.properties.parent) as string | undefined;

  while (parent && !seen.has(parent)) {
    seen.add(parent);
    const ancestor = await store.getResource(parent);

    for (const agent of ancestor.getSubjects(APPEND_RIGHT)) {
      rights.push({ for: agent, setIn: ancestor.subject });
    }

    parent = ancestor.get(core.properties.parent) as string | undefined;
  }

  return rights;
}

const buildKey = (right: AppendRight) => `${right.for}::${right.setIn}`;

function toMergedRights(rights: Right[], append: AppendRight[]): MergedRight[] {
  const rightsMap = new Map<string, MergedRight>();

  rights.forEach(right => {
    const key = buildKey(right);
    const existing = rightsMap.get(key) ?? {
      read: false,
      write: false,
      agentSubject: right.for,
      setIn: right.setIn,
    };

    existing.read ||= right.type === RightType.READ;
    existing.write ||= right.type === RightType.WRITE;

    rightsMap.set(key, existing);
  });

  for (const right of append) {
    const key = buildKey(right);

    rightsMap.set(key, {
      read: false,
      write: false,
      agentSubject: right.for,
      setIn: right.setIn,
      ...rightsMap.get(key),
      append: true,
    });
  }

  return Array.from(rightsMap.values());
}
