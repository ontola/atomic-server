import {
  commits,
  isJSONObject,
  server,
  type AtomicValue,
  type Resource,
} from '@tomic/react';

export interface AtomicDiff {
  oldResource?: Resource;
  newResource: Resource;
  changedProps: string[];
}

export function isPropEqual(
  oldProp: AtomicValue,
  newProp: AtomicValue,
): boolean {
  if (oldProp instanceof Uint8Array && newProp instanceof Uint8Array) {
    if (oldProp.length !== newProp.length) return false;

    for (let i = 0; i < oldProp.length; i++) {
      if (oldProp[i] !== newProp[i]) return false;
    }

    return true;
  }

  if (oldProp instanceof Uint8Array || newProp instanceof Uint8Array) {
    return false;
  }

  if (isJSONObject(oldProp) && isJSONObject(newProp)) {
    return JSON.stringify(oldProp) === JSON.stringify(newProp);
  }

  if (Array.isArray(oldProp) && Array.isArray(newProp)) {
    return JSON.stringify(oldProp) === JSON.stringify(newProp);
  }

  return oldProp === newProp;
}

/**
 * Bookkeeping of every save and what the server derives (it arrives with the
 * answer to a save), never something a person or the assistant changed.
 */
const isBookkeeping = (key: string) =>
  key.includes('loroUpdate') ||
  key.includes('lastCommit') ||
  key === commits.properties.createdAt ||
  key === server.properties.createdBy;

export function getChangedProps(
  oldResource: Resource | undefined,
  newResource: Resource,
): string[] {
  const changedProps: string[] = [];

  if (!oldResource) {
    return newResource
      .getEntries()
      .map(([key]) => key)
      .filter(key => !isBookkeeping(key));
  }

  for (const [key, value] of oldResource.getEntries()) {
    if (isBookkeeping(key)) continue;

    if (!isPropEqual(value, newResource.get(key))) {
      changedProps.push(key);
    }
  }

  for (const [key] of newResource.getEntries()) {
    if (isBookkeeping(key)) continue;

    if (oldResource.get(key) === undefined) {
      changedProps.push(key);
    }
  }

  return changedProps;
}

export function useResourceDiff(
  oldResource: Resource | undefined,
  newResource: Resource,
): AtomicDiff {
  const changedProps = getChangedProps(oldResource, newResource);

  return {
    oldResource,
    newResource,
    changedProps,
  };
}
