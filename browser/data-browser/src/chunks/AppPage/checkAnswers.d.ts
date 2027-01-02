import type { HostReply, HostRequest } from './hostStore';

export const CHECK_NO_DATA_MESSAGE: string;
export const OUTSIDE_APP_MESSAGE: string;

/** Where a resource is, what it is and who may reach it. */
export const PLACE_AND_RIGHTS: readonly string[];

export function ownRightsMistake(property: string): string;
export function formMistake(
  property: string,
  isComputed?: boolean,
): string | undefined;
export function isAboutExample(message: string): boolean;
export function isUnknownColumn(message: string): boolean;

/** All a checked app can see. See `readCheckedApp`. */
export interface CheckedApp {
  app: string;
  /** The language the person has Atomic in. */
  locale?: string;
  /** What a form calls the columns that everybody has, in that language. */
  labels?: Record<string, string>;
  /** And its buttons. */
  buttons?: { save: string; cancel: string };
  /** What `getData()` answers. */
  data?: {
    table: string;
    rowClass?: string;
    tables?: Record<string, { table: string; rowClass: string }>;
  };
  /** Whether its own tables have made-up rows too. */
  filled?: boolean;
  /** Definitions by subject: values by property. */
  resources: Record<string, Record<string, unknown>>;
  /** Tables that are not the app's, which get made-up rows. `writable`: a
   *  person let the app write there. `asks`: they are asked when it does. */
  outside?: {
    table: string;
    rowClass: string;
    writable: boolean;
    asks?: boolean;
  }[];
  /** Rows that the code of the app names, with the table of each and the class
   *  of its rows: what an app that takes a row for a table is told. */
  rows?: Record<string, { table: string; rowClass: string }>;
}

export function selectMistake(
  column: {
    name: string;
    options: { subject: string; name: string }[];
    /** Whether a row has at most one. */
    single: boolean;
  },
  value: unknown,
): string | undefined;

export function datatypeMistake(
  column: { name: string; datatype?: string },
  value: unknown,
): string | undefined;

export function propertyMistake(property: string): string | undefined;

export function preferenceMistake(value: unknown): string | undefined;

/** What an app was seen doing with the rows of one of its tables, or has the
 *  buttons of `store.ui.list` for. */
export interface SeenRows {
  /** Its name. */
  table: string;
  did: ('add' | 'change' | 'delete')[];
}

export interface CheckHost {
  answer: (request: HostRequest) => HostReply;
  listed: (list: { table?: string; add?: boolean }) => void;
  limited: () => boolean;
  madeUp: () => string[];
  asksFor: () => string[];
  changes: () => string[];
  usesOwn: () => boolean;
  savedNothing: () => boolean;
  linksToGone: () => string[];
  made: () => Record<string, Record<string, unknown>>;
  seen: () => SeenRows[];
}

export function checkHost(
  known: CheckedApp,
  options?: {
    validate?: (datatype: string, value: unknown) => void;
    changed?: (subject: string) => void;
  },
): CheckHost;
