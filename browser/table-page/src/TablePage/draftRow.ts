import {
  GENESIS,
  Resource,
  commits,
  core,
  isAtomicIdentifier,
  useStore,
  type Core,
  type Store,
} from '@tomic/react';
import { useSyncExternalStore } from 'react';

const DRIVE = 'https://atomicdata.dev/properties/drive';

/** What `store.newResource` writes into a row before the user types. */
const SEEDED = new Set<string>([
  core.properties.isA,
  core.properties.parent,
  DRIVE,
  GENESIS,
  commits.properties.createdAt,
]);

/**
 * A new row whose genesis has not been signed yet. It has its final subject,
 * but it exists only in this tab until it is saved.
 */
export function isUnsavedDraft(resource: Resource): boolean {
  return resource.new && isAtomicIdentifier(resource.subject);
}

/** Whether the row holds anything beyond what creating it wrote. */
export function hasUserContent(resource: Resource): boolean {
  return resource.getEntries().some(([property]) => !SEEDED.has(property));
}

/**
 * Whether the row has a value for every property its classes require. The
 * server refuses a genesis without them, and a refused genesis is dropped
 * while the row already counts as saved: every later edit was then sent on its
 * own and refused again, one error toast per edit (#2994). A class that is not
 * loaded is skipped; the server stays the authority.
 */
export function hasRequiredValues(resource: Resource, store: Store): boolean {
  return resource
    .getClasses()
    .every(classSubject =>
      (
        store.getResourceLoading<Core.Class>(classSubject).props.requires ?? []
      ).every(property => resource.get(property) !== undefined),
    );
}

/** A draft row the user has filled in enough to save. */
export function isDraftReadyToSave(resource: Resource, store: Store): boolean {
  return (
    isUnsavedDraft(resource) &&
    hasUserContent(resource) &&
    hasRequiredValues(resource, store)
  );
}

/**
 * {@link isUnsavedDraft}, kept current: `new` is a plain field on the resource,
 * so reading it during render goes stale once the row is saved.
 */
export function useIsUnsavedDraft(resource: Resource): boolean {
  const store = useStore();

  return useSyncExternalStore(
    callback => store.subscribe(resource.subject, callback),
    () => isUnsavedDraft(resource),
  );
}

/**
 * A draft with something in it that cannot be saved, because a value its class
 * requires is missing.
 */
export function useIsIncompleteDraft(resource: Resource): boolean {
  const store = useStore();

  return useSyncExternalStore(
    callback => store.subscribe(resource.subject, callback),
    () =>
      isUnsavedDraft(resource) &&
      hasUserContent(resource) &&
      !hasRequiredValues(resource, store),
  );
}

/** A draft this session created that has since been saved. */
export function isSavedDraft(resource: Resource): boolean {
  return !resource.new && isAtomicIdentifier(resource.subject);
}
