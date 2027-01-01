// @wc-ignore-file
import { collections, forms } from '@tomic/react';

const { properties } = collections;

/**
 * What a server adds to its answer instead of reading it from the resource: the
 * members of a Collection and what is counted over them, and the summary of the
 * answers to a Form.
 */
const COMPUTED = new Set<string>([
  properties.members,
  properties.totalMembers,
  properties.totalMembersIsLowerBound,
  properties.totalPages,
  properties.aggregates,
  forms.properties.formSubmissionSummary,
]);

/**
 * The values of a resource that a view may have once it may read that resource.
 * Computed ones are about other resources, which the view may not read just
 * because it can read this one. `store.query` lists those it may.
 */
export function storedValues<T>(entries: [string, T][]): [string, T][] {
  return entries.filter(([property]) => !COMPUTED.has(property));
}
