/* -----------------------------------
 * GENERATED WITH @tomic/cli
 * For more info on how to use ontologies: https://github.com/atomicdata-dev/atomic-server/blob/develop/browser/cli/readme.md
 * -------------------------------- */

import type { OntologyBaseObject, BaseProps } from '../index.js';

export const collections = {
  classes: {
    collection: 'https://atomicdata.dev/classes/Collection',
  },
  properties: {
    members: 'https://atomicdata.dev/properties/collection/members',
    currentPage: 'https://atomicdata.dev/properties/collection/currentPage',
    pageSize: 'https://atomicdata.dev/properties/collection/pageSize',
    property: 'https://atomicdata.dev/properties/collection/property',
    totalMembers: 'https://atomicdata.dev/properties/collection/totalMembers',
    totalMembersIsLowerBound:
      'https://atomicdata.dev/properties/collection/totalMembersIsLowerBound',
    totalPages: 'https://atomicdata.dev/properties/collection/totalPages',
    value: 'https://atomicdata.dev/properties/collection/value',
    sortBy: 'https://atomicdata.dev/properties/collection/sortBy',
    sortDesc: 'https://atomicdata.dev/properties/collection/sortDesc',
    aggregates: 'https://atomicdata.dev/properties/collection/aggregates',
    includeExternal:
      'https://atomicdata.dev/properties/collection/includeExternal',
  },
  __classDefs: {
    ['https://atomicdata.dev/classes/Collection']: [
      'https://atomicdata.dev/properties/name',
      'https://atomicdata.dev/properties/description',
      'https://atomicdata.dev/properties/collection/currentPage',
      'https://atomicdata.dev/properties/collection/members',
      'https://atomicdata.dev/properties/collection/pageSize',
      'https://atomicdata.dev/properties/collection/property',
      'https://atomicdata.dev/properties/collection/sortBy',
      'https://atomicdata.dev/properties/collection/sortDesc',
      'https://atomicdata.dev/properties/collection/totalMembers',
      'https://atomicdata.dev/properties/collection/totalMembersIsLowerBound',
      'https://atomicdata.dev/properties/collection/totalPages',
      'https://atomicdata.dev/properties/collection/aggregates',
      'https://atomicdata.dev/properties/collection/value',
      'https://atomicdata.dev/properties/collection/includeExternal',
      'https://atomicdata.dev/properties/incomplete',
    ],
  },
} as const satisfies OntologyBaseObject;

// eslint-disable-next-line @typescript-eslint/no-namespace
export namespace Collections {
  export type Collection = typeof collections.classes.collection;
}

declare module '../index.js' {
  interface Classes {
    [collections.classes.collection]: {
      requires: BaseProps;
      recommends:
        | 'https://atomicdata.dev/properties/name'
        | 'https://atomicdata.dev/properties/description'
        | typeof collections.properties.currentPage
        | typeof collections.properties.members
        | typeof collections.properties.pageSize
        | typeof collections.properties.property
        | typeof collections.properties.sortBy
        | typeof collections.properties.sortDesc
        | typeof collections.properties.totalMembers
        | typeof collections.properties.totalMembersIsLowerBound
        | typeof collections.properties.totalPages
        | typeof collections.properties.aggregates
        | typeof collections.properties.value
        | typeof collections.properties.includeExternal
        | 'https://atomicdata.dev/properties/incomplete';
    };
  }

  interface PropTypeMapping {
    [collections.properties.members]: string[];
    [collections.properties.currentPage]: number;
    [collections.properties.pageSize]: number;
    [collections.properties.property]: string;
    [collections.properties.totalMembers]: number;
    [collections.properties.totalMembersIsLowerBound]: boolean;
    [collections.properties.totalPages]: number;
    // `value` is declared without null: JSONValue has no null, and a statistic
    // with nothing to compute is read through `AggregateOutcome` (collection.ts),
    // which does model that case.
    [collections.properties.aggregates]: Array<{
      property?: string;
      function?: string;
      value?: number;
      count?: number;
      groups?: Array<{ key?: string; value?: number; count?: number }>;
      groups_truncated?: boolean;
    }>;
    [collections.properties.value]: string;
    [collections.properties.sortBy]: string;
    [collections.properties.sortDesc]: boolean;
    [collections.properties.includeExternal]: boolean;
  }

  interface PropSubjectToNameMapping {
    [collections.properties.members]: 'members';
    [collections.properties.currentPage]: 'currentPage';
    [collections.properties.pageSize]: 'pageSize';
    [collections.properties.property]: 'property';
    [collections.properties.totalMembers]: 'totalMembers';
    [collections.properties
      .totalMembersIsLowerBound]: 'totalMembersIsLowerBound';
    [collections.properties.totalPages]: 'totalPages';
    [collections.properties.aggregates]: 'aggregates';
    [collections.properties.value]: 'value';
    [collections.properties.sortBy]: 'sortBy';
    [collections.properties.sortDesc]: 'sortDesc';
    [collections.properties.includeExternal]: 'includeExternal';
  }
}
