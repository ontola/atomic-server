import type { HostReply, HostRequest } from './hostStore';

export const CHECK_NO_DATA_MESSAGE: string;
export const OUTSIDE_APP_MESSAGE: string;

/** All a checked app can see. See `readCheckedApp`. */
export interface CheckedApp {
  app: string;
  /** What `getData()` answers. */
  data?: {
    table: string;
    rowClass?: string;
    tables?: Record<string, { table: string; rowClass: string }>;
  };
  /** Definitions by subject: values by property. */
  resources: Record<string, Record<string, unknown>>;
  /** Tables that are not the app's, which get made-up rows. `writable`: a
   *  person let the app write there. */
  outside?: { table: string; rowClass: string; writable: boolean }[];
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

export interface CheckHost {
  answer: (request: HostRequest) => HostReply;
  limited: () => boolean;
  madeUp: () => string[];
  made: () => Record<string, Record<string, unknown>>;
}

export function checkHost(
  known: CheckedApp,
  options?: {
    validate?: (datatype: string, value: unknown) => void;
    changed?: (subject: string) => void;
  },
): CheckHost;
