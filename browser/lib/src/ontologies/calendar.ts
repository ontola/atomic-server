/* -----------------------------------
 * Hand-maintained, in the shape @tomic/cli generates.
 *
 * The `calendar` ontology is defined in `lib/defaults/calendar.json` and
 * bootstrapped by every server, but it is not published on atomicdata.dev, so
 * `ad-generate ontologies` cannot produce this file. Keep it in sync with the
 * JSON by hand until it is published.
 * -------------------------------- */

import type { OntologyBaseObject, BaseProps, JSONValue } from '../index.js';

export const calendar = {
  classes: {
    calendarFeed: 'https://atomicdata.dev/classes/CalendarFeed',
  },
  properties: {
    feedToken: 'https://atomicdata.dev/properties/feedToken',
    feedSources: 'https://atomicdata.dev/properties/feedSources',
    feedPrivateSources: 'https://atomicdata.dev/properties/feedPrivateSources',
    feedClasses: 'https://atomicdata.dev/properties/feedClasses',
    calendarMapping: 'https://atomicdata.dev/properties/calendarMapping',
    feedSignature: 'https://atomicdata.dev/properties/feedSignature',
  },
  __classDefs: {
    ['https://atomicdata.dev/classes/CalendarFeed']: [
      'https://atomicdata.dev/properties/name',
      'https://atomicdata.dev/properties/feedToken',
      'https://atomicdata.dev/properties/feedClasses',
      'https://atomicdata.dev/properties/calendarMapping',
      'https://atomicdata.dev/properties/feedSources',
      'https://atomicdata.dev/properties/feedPrivateSources',
      'https://atomicdata.dev/properties/feedSignature',
    ],
  },
} as const satisfies OntologyBaseObject;

// eslint-disable-next-line @typescript-eslint/no-namespace
export namespace Calendar {
  export type CalendarFeed = typeof calendar.classes.calendarFeed;
}

declare module '../index.js' {
  interface Classes {
    [calendar.classes.calendarFeed]: {
      requires:
        | BaseProps
        | 'https://atomicdata.dev/properties/name'
        | typeof calendar.properties.feedToken
        | typeof calendar.properties.feedClasses
        | typeof calendar.properties.calendarMapping;
      recommends:
        | typeof calendar.properties.feedSources
        | typeof calendar.properties.feedPrivateSources
        | typeof calendar.properties.feedSignature;
    };
  }

  interface PropTypeMapping {
    [calendar.properties.feedToken]: string;
    [calendar.properties.feedSources]: string[];
    [calendar.properties.feedPrivateSources]: string[];
    [calendar.properties.feedClasses]: string[];
    [calendar.properties.calendarMapping]: JSONValue;
    [calendar.properties.feedSignature]: string;
  }

  interface PropSubjectToNameMapping {
    [calendar.properties.feedToken]: 'feedToken';
    [calendar.properties.feedSources]: 'feedSources';
    [calendar.properties.feedPrivateSources]: 'feedPrivateSources';
    [calendar.properties.feedClasses]: 'feedClasses';
    [calendar.properties.calendarMapping]: 'calendarMapping';
    [calendar.properties.feedSignature]: 'feedSignature';
  }
}
