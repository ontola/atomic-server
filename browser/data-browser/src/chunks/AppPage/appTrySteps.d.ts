import type { Unsaved } from './appCheck';
import type { CheckedApp, CheckHost, SeenRows } from './checkAnswers.js';

/** One thing a person would do, or look for. */
export interface TryStep {
  press?: string;
  type?: string;
  into?: string;
  /** What to type, for a model that says `"type": "text"` with it. */
  text?: string;
  /** An option of a list. */
  select?: string;
  key?: string;
  drag?: string;
  to?: string;
  /** Seconds that pass at once. */
  wait?: number;
  see?: string;
  reopen?: boolean;
}

export interface TryReport {
  /** `unknown`: something the check cannot do or see. */
  tried: 'ok' | 'failed' | 'unknown';
  steps: string[];
  error?: string;
  /** Its visible text, after the last step. */
  shows?: string;
  /** What is in its tables then, by name of the table. */
  saved?: Record<string, unknown>;
  /** What it was seen doing with the rows of its tables. */
  seen?: SeenRows[];
  /** It used nothing that saves, while a text was missing. */
  savedNothing?: string;
  /** Something was not there that an earlier try may have saved. */
  startsEmpty?: string;
  /** It showed its own stylesheet as text. */
  showsStyles?: string;
  /** Rows it saved that are nowhere on the screen. */
  notShown?: string;
  /** It showed an id. */
  showsId?: string;
  note?: string;
  madeUp?: string;
  asksUser?: string;
  notSaved?: string;
  linksToGone?: string;
  couldNotTell?: string[];
  next?: string;
}

/** What the driver answers to a step (`checkDriver.js`). */
export interface Stepped {
  problem?: string;
  unsure?: boolean;
  /** Nothing was done, as what the step needs is not there. */
  missing?: boolean;
  note?: string;
  /** The first id that the app showed. */
  id?: string;
  text: string;
  inFields: string;
  inLabels: string;
  canvas: boolean;
  unsaved?: Unsaved[];
}

/** Why the app does not open. */
export interface TryProblem {
  message: string;
  stack?: string;
  certain: boolean;
}

export class TrySteps {
  public constructor(options: {
    steps: TryStep[];
    known: CheckedApp;
    host: CheckHost;
    frame: {
      open: () => Promise<TryProblem | undefined>;
      ask: (step: TryStep) => Promise<Stepped | undefined>;
      pause: (ms: number) => Promise<unknown>;
      now: () => number;
      silence: () => string;
      limited: () => boolean;
      doubt?: (wanted: string, seen: boolean) => string | undefined;
      lacks?: () => string[];
    };
    words: { tooLate: string; note: string; next: string; limit?: string };
  });
  public run(): Promise<TryReport>;
  public stop(): void;
  public threw(
    message: string,
    how: { where?: string; certain: boolean },
  ): void;
  public refused(call: string, message: string): void;
  public logs(text: string): void;
  public tells(text: string): void;
  public agrees(question: string): void;
  public dismisses(what: string): void;
}

export function brief(value: unknown, chars: number): string;
export function unsavedNote(what: string[]): string;
export function madeUpNote(tables: string[]): string;
export function brokenWithRows(message: string): string;
export function asksNote(tables: string[]): string;
export function neverSeen(seen: SeenRows[]): string;
export function notSeenNote(never: string, where: string): string;
export function idNote(id: string): string;
export function savedIn(
  known: CheckedApp,
  made: Record<string, Record<string, unknown>>,
): Record<string, unknown>;
