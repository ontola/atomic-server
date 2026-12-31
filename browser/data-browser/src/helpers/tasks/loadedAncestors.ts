import { core, type Resource, type Store } from '@tomic/react';

/**
 * The parents of `resource` up to its drive, nearest first. A parent that is
 * not loaded yet ends the list and is asked for, once: at the server of
 * `drive`, because it names no drive until it is here.
 */
export function loadedAncestors(
  store: Store,
  resource: Resource,
  drive?: string,
): Resource[] {
  const key = (subject: string) => store.normalizeSubject(subject);
  const seen = new Set([key(resource.subject)]);
  const found: Resource[] = [];
  let at = resource;

  while (!drive || key(at.subject) !== key(drive)) {
    const parent = at.get(core.properties.parent);
    if (typeof parent !== 'string' || !parent || seen.has(key(parent))) break;
    seen.add(key(parent));
    at = store.getResourceLoading(parent, { drive });
    found.push(at);
  }

  return found;
}
