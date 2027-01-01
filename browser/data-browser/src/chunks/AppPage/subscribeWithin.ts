import { core, StoreEvents, type Resource, type Store } from '@tomic/react';
import { canonicalizeScheme } from '@tomic/lib';

/** Rows come in many at a time: a page of them, or an import. */
const TOGETHER_MS = 100;

/**
 * Calls back when `subject` changes, and when something directly in it is
 * added, changed or deleted, on any device. The store tells only the first: a
 * table does not change when it gets a row, so an app that followed its table
 * did not show the row until it was opened again.
 */
export function subscribeWithin(
  store: Store,
  subject: string,
  changed: () => void,
): () => void {
  const place = canonicalizeScheme(subject);

  const isIn = (resource: Resource) => {
    const parent = resource.get(core.properties.parent) as unknown;

    return typeof parent === 'string' && canonicalizeScheme(parent) === place;
  };

  /** What is in it, each with the values it had when that was last told. */
  const inside = new Map<string, string | undefined>();

  for (const resource of store.resources.values())
    if (isIn(resource))
      inside.set(canonicalizeScheme(resource.subject), undefined);

  let timer: ReturnType<typeof setTimeout> | undefined;

  const tell = () => {
    timer ??= setTimeout(() => {
      timer = undefined;
      changed();
    }, TOGETHER_MS);
  };

  const stops = [
    store.subscribe(subject, changed),
    store.on(StoreEvents.ResourceUpdated, resource => {
      if (resource.loading || resource.error) return;
      const key = canonicalizeScheme(resource.subject);

      if (!isIn(resource)) {
        // It was moved.
        if (inside.delete(key)) tell();

        return;
      }

      // Reading a row can update it without a change. Telling the app of that
      // would have it read the row again.
      const values = JSON.stringify(
        Object.entries(resource.getPropVals()).filter(
          ([, value]) => !(value instanceof Uint8Array),
        ),
      );
      if (inside.get(key) === values) return;
      inside.set(key, values);
      tell();
    }),
    store.on(StoreEvents.ResourceRemoved, removed => {
      if (inside.delete(canonicalizeScheme(removed))) tell();
    }),
  ];

  return () => {
    clearTimeout(timer);
    stops.forEach(stop => stop());
  };
}
