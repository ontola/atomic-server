import { server, type Resource } from '@tomic/react';

/**
 * The property values a view gets, with who created the resource. A
 * resource in the browser carries its creator in its genesis certificate,
 * not as a `createdBy` property (the server only materializes one for its
 * index), so without this a view could not tell who made it.
 */
export function withCreatedBy<T extends Record<string, unknown>>(
  resource: Pick<Resource, 'getCreatedBy'>,
  propVals: T,
): T {
  const createdBy = resource.getCreatedBy();

  if (
    createdBy === undefined ||
    propVals[server.properties.createdBy] !== undefined
  )
    return propVals;

  return { ...propVals, [server.properties.createdBy]: createdBy };
}
