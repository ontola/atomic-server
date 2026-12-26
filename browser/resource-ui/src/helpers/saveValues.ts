import {
  SaveQueuedError,
  type AtomicValue,
  type Resource,
  type Store,
} from '@tomic/react';

/**
 * Changes `resource` and saves it, for the signed-in person. When that is
 * refused it has its old values again: a value that is only on this device
 * looks saved, and a second try would find nothing to do. `undefined` removes
 * a value.
 */
export async function saveValues(
  store: Store,
  resource: Resource,
  values: Record<string, AtomicValue | undefined>,
): Promise<void> {
  const [allowed, reason] = await resource.canWrite(store.getAgent()?.subject);
  if (!allowed) throw new Error(reason ?? 'You have no rights to change this.');

  const before = Object.keys(values).map(
    property => [property, resource.get(property)] as const,
  );

  const put = async (
    all: (readonly [string, AtomicValue | undefined])[],
    validate = true,
  ) => {
    for (const [property, value] of all)
      if (value === undefined) resource.remove(property);
      else await resource.set(property, value, validate);
  };

  try {
    await put(Object.entries(values));
    await resource.save();
  } catch (e) {
    // Kept here, and sent later.
    if (!(e instanceof SaveQueuedError)) await put(before, false);
    throw e;
  }
}
