import { server, type Resource } from '@tomic/react';

/**
 * The property values a view gets, with who created the resource. A
 * resource in the browser carries its creator in its genesis certificate,
 * not as a `createdBy` property (the server only materializes one for its
 * index), so without this a view could not tell who made it. The
 * certificate wins over a `createdBy` value already in `propVals`.
 */
export function withCreatedBy<T extends Record<string, unknown>>(
  resource: Pick<Resource, 'getCreatedBy'>,
  propVals: T,
): T {
  // `getCreatedBy` prefers the genesis certificate over a `createdBy`
  // value, which a client can set to anyone.
  const createdBy = resource.getCreatedBy();

  if (createdBy === undefined) return propVals;

  return { ...propVals, [server.properties.createdBy]: createdBy };
}
