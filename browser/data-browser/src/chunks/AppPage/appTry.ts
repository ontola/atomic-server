// @wc-ignore-file
import type { FrameSession } from '@helpers/extensions/FrameBridge';
import { core } from '@tomic/lib';
import { CHECK_NO_DATA_MESSAGE } from './checkBridge';
import type { CheckedApp } from './checkBridge';
import {
  CheckedFrame,
  OPEN_MS,
  brief,
  explained,
  isCertain,
  verdictOfFailure,
  type FrameCheck,
  type Unsaved,
} from './appCheck';
import { madeUpNote, unsavedNote } from './appCheckReport';

/** One thing a person would do, or look for. */
export interface TryStep {
  press?: string;
  type?: string;
  into?: string;
  /** What to type, for a model that says `"type": "text"` with it. */
  text?: string;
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
  note?: string;
  madeUp?: string;
  notSaved?: string;
  couldNotTell?: string[];
  next?: string;
}

/** What the driver answers to a step (`checkDriver.js`). */
interface Stepped {
  problem?: string;
  unsure?: boolean;
  note?: string;
  text: string;
  inFields: string;
  inLabels: string;
  canvas: boolean;
  unsaved?: Unsaved[];
}

export const MOST_STEPS = 40;
/** How long the app may take to answer to one step. */
const STEP_MS = 8000;
/** How long a text may take to appear: an app has timers and saves things. */
const SEE_MS = 4000;
const LOOK_MS = 250;
/** How long all of it may take: the next check waits for this one. */
const MOST_MS = 120_000;

const SHOWS_CHARS = 1000;
const NOTE_CHARS = 700;
/** Of all that the app logged, threw and told together. */
const HAPPENED_CHARS = 6000;
/** How often the text is given again for a `see` that failed. */
const MOST_LOOKS = 3;
const MOST_ROWS = 4;
const MOST_COLUMNS = 10;
const VALUE_CHARS = 80;

/** Atomic's own windows, which a check closes at once. */
const DISMISSED = ['menu', 'pickResource', 'pickFile', 'form'];

/**
 * Takes a few steps in an app and says what came of each, so that the model
 * that wrote the app can see whether it does what was asked.
 *
 * It is the automatic check (`AppCheck`) with steps that somebody chose: the
 * same frame, the same store that is gone afterwards, and as little to see for
 * the person. Opening the app again gives it a new frame on that same store.
 */
export class AppTry extends CheckedFrame {
  private session: FrameSession | undefined;
  /** The frame that counts: an older one may still have something to say. */
  private frame: FrameCheck | undefined;
  private openings = 0;
  private opened: ((problem?: TryProblem) => void) | undefined;
  private answered: ((stepped?: Stepped) => void) | undefined;
  /** What happened during the step that is being taken. */
  private threwNow: string[] = [];
  private asides: string[] = [];
  private happenedChars = 0;
  /** What it logged so far, each once. */
  private logged = new Set<string>();
  /** What it told the person outside its own screen, such as in a toast, since
   *  the last thing that was done. */
  private told: string[] = [];
  private couldNotTell = new Set<string>();
  /** What was set and not saved when the app was opened again. */
  private lost: string[] = [];
  private isWrong = false;
  private looks = 0;
  /** Out of time, or nobody waits for it any more. */
  private stopped = false;

  public constructor(
    private known: CheckedApp,
    private steps: TryStep[],
    /** Puts the app in a new frame that talks to this. */
    private show: (frame: FrameCheck) => void,
  ) {
    super(known);
  }

  /** `signal`: the person pressed Stop. */
  public async run(signal?: AbortSignal): Promise<TryReport> {
    const mistake = mistakeIn(this.steps);
    if (mistake) return { tried: 'unknown', steps: [], error: mistake };

    const stop = () => {
      this.stopped = true;
      this.answered?.();
      this.opened?.(TOO_LATE);
    };

    const timer = setTimeout(stop, MOST_MS);
    signal?.addEventListener('abort', stop);
    if (signal?.aborted) stop();

    try {
      return await this.takeSteps();
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      // From here on no frame is heard.
      this.frame = undefined;
    }
  }

  private async takeSteps(): Promise<TryReport> {
    const problem = await this.open();
    if (problem) return problemOpening(problem, 'The app does not open: ');

    const steps = this.steps.flatMap((given, nth) =>
      inOrder(given).map(step => ({ step, nth })),
    );
    const done: string[] = [];
    let last = await this.ask({});
    this.sayWhatHappened(done);

    if (!last) {
      this.couldNotTell.add('Anything after it opened.');
      done.push(`Nothing was tried: ${this.silence()}.`);

      return this.report(done, last);
    }

    for (const [i, { step, nth }] of steps.entries()) {
      // As the model counts them: typing and Enter in one is one step.
      if (nth === MOST_STEPS) {
        done.push(
          `Stopped here: ${MOST_STEPS} steps is the most in one try. ${this.steps.length - nth} more not tried.`,
        );
        this.couldNotTell.add(`What the steps after ${MOST_STEPS} do.`);
        break;
      }

      const { said, now, stop } = await this.take(step, last);
      done.push(`${i + 1}. ${nameOf(step)}: ${said}`);
      this.sayWhatHappened(done);
      // Without an answer, what it showed before says something too.
      last = now ?? (step.reopen ? undefined : last);

      if (stop) {
        done.push(...leftOut(steps.length - i - 1));
        break;
      }
    }

    return this.report(done, last);
  }

  /** `stop`: what comes after it would say nothing. */
  private async take(
    step: TryStep,
    last: Stepped | undefined,
  ): Promise<{ said: string; now?: Stepped; stop?: boolean }> {
    if (step.see !== undefined) return this.lookFor(step.see, last);
    this.told = [];

    if (step.reopen) {
      this.lost.push(...(last?.unsaved ?? []).map(each => each.what));
      const problem = await this.open();

      if (problem) {
        this.blames(problem.certain, 'Why it did not open again.');

        return {
          said: `the app does not open again: ${problem.message}`,
          stop: true,
        };
      }
    }

    const now = await this.ask(step.reopen ? {} : step);
    if (now && !now.problem)
      return { said: now.note ? `done (${now.note})` : 'done', now };

    this.blames(
      now && !now.unsure && !this.host.limited(),
      'A step this check could not do.',
    );

    return {
      said: `not done, ${now?.problem ?? this.silence()}`,
      now,
      stop: true,
    };
  }

  private async lookFor(wanted: string, last: Stepped | undefined) {
    const { seen, now } = await this.see(wanted, last);
    if (seen) return { said: seen, now };

    if (!now) {
      this.couldNotTell.add('Whether a text was there.');

      return { said: `could not tell, ${this.silence()}`, stop: true };
    }

    if (now.canvas) {
      this.couldNotTell.add('What is drawn on a canvas.');

      return {
        said: 'could not tell, as the check cannot read a canvas',
        now,
      };
    }

    this.blames(
      !this.host.limited(),
      'Whether a text would be there with what the app asked for and this check does not have.',
    );

    return {
      said:
        this.looks++ < MOST_LOOKS
          ? `NOT there. The app shows: ${brief(now.text, NOTE_CHARS) || 'no text'}`
          : 'NOT there',
      now,
    };
  }

  /** It is the app's fault, or else there is a doubt to name. */
  private blames(certain: boolean | undefined, doubt: string) {
    if (certain) this.isWrong = true;
    else this.couldNotTell.add(doubt);
  }

  private silence(): string {
    return this.stopped
      ? TOO_LATE.message
      : 'the app did not answer for 8 seconds';
  }

  private report(steps: string[], last: Stepped | undefined): TryReport {
    const tried = this.isWrong
      ? 'failed'
      : this.couldNotTell.size > 0
        ? 'unknown'
        : 'ok';

    const madeUp = this.host.madeUp();
    const unsaved = [
      ...new Set([
        ...this.lost,
        ...(last?.unsaved ?? []).flatMap(each => (each.past ? each.what : [])),
      ]),
    ];

    return {
      tried,
      steps,
      ...(last ? { shows: brief(last.text, SHOWS_CHARS) || 'no text' } : {}),
      saved: savedIn(this.known, this.host.made()),
      note: 'What is in `saved` was only in this check, and the user does not see it. Test with try_app alone: rows or plugins you make to test stay in their drive.',
      ...(madeUp.length ? { madeUp: madeUpNote(madeUp) } : {}),
      ...(unsaved.length
        ? { notSaved: brief(unsavedNote(unsaved), NOTE_CHARS) }
        : {}),
      ...(this.couldNotTell.size > 0
        ? {
            couldNotTell: [
              ...this.couldNotTell,
              'This is a limit of the check, not a fault in the app.',
            ],
          }
        : {}),
      ...(tried === 'failed'
        ? {
            next: 'Do not say it works yet. Is the app wrong? Fix it with `edits` in update_app and try again. Is only the label or text in your step wrong? Change the step. If you stop here, tell the user what does not work.',
          }
        : {}),
    };
  }

  private async open(): Promise<TryProblem | undefined> {
    if (this.stopped) return TOO_LATE;

    return new Promise(resolve => {
      const settle = (problem?: TryProblem) => {
        clearTimeout(timer);
        this.opened = undefined;
        resolve(problem);
      };

      const timer = setTimeout(
        () =>
          settle({
            message: 'it was not done after 8 seconds, so it may just be slow',
            certain: false,
          }),
        OPEN_MS,
      );
      this.opened = settle;
      this.session = undefined;

      const frame: FrameCheck = {
        opening: ++this.openings,
        failed: (message, stack) => {
          if (this.frame === frame) this.failed(message, stack);
        },
        handle: (data, session) => {
          if (this.frame === frame) this.handle(data, session);
        },
      };
      this.frame = frame;
      this.show(frame);
    });
  }

  public failed(message: string, stack?: string) {
    const verdict = verdictOfFailure(message, stack, this.host.limited());
    this.opened?.({
      message: verdict.verdict === 'renders' ? message : verdict.message,
      stack,
      certain: verdict.verdict === 'broken',
    });
  }

  /** Undefined without an answer. A try ends there: an answer that comes
   *  later would be taken for the one to the next step. */
  private async ask(step: TryStep): Promise<Stepped | undefined> {
    if (this.stopped) return undefined;

    return new Promise(resolve => {
      const settle = (stepped?: Stepped) => {
        clearTimeout(timer);
        this.answered = undefined;
        resolve(stepped);
      };

      const timer = setTimeout(settle, STEP_MS);
      this.answered = settle;
      this.session?.post({ type: '__atomic_check_step', step });
    });
  }

  /** Waits for a text, wherever a person or a screen reader would find it. */
  private async see(wanted: string, before: Stepped | undefined) {
    const until = Date.now() + SEE_MS;
    const has = (text = '') => plain(text).includes(plain(wanted));
    let now = before;

    while (true) {
      const seen = has(now?.text)
        ? 'there'
        : has(now?.inFields)
          ? 'there, in a field'
          : has(now?.inLabels)
            ? 'there, as a label'
            : this.told.some(has)
              ? 'there, in a message to the person'
              : undefined;
      if (seen || Date.now() >= until) return { seen, now };
      await new Promise(resolve => setTimeout(resolve, LOOK_MS));
      now = await this.ask({});
      if (!now) return { seen, now };
    }
  }

  private sayWhatHappened(done: string[]) {
    const happened = [...new Set([...this.threwNow, ...this.asides])];
    this.threwNow = [];
    this.asides = [];

    for (const each of happened.slice(0, 3)) {
      if (this.happenedChars > HAPPENED_CHARS) return;
      this.happenedChars += each.length;
      done.push(
        `   ${this.happenedChars > HAPPENED_CHARS ? 'more happened, which is left out from here on' : each}`,
      );
    }
  }

  protected hears(data: Record<string, unknown>): void {
    if (data.type === '__atomic_check_stepped')
      this.answered?.(data as unknown as Stepped);
    if (data.type === '__atomic_check_dismissed')
      this.dismisses(String(data.what));
    if (data.__atomic === true && DISMISSED.includes(String(data.op)))
      this.dismisses(`store.ui.${data.op}()`);
  }

  protected rendered(_children: number, session: FrameSession): void {
    this.session = session;
    this.opened?.();
  }

  protected threw(message: string, stack?: string): void {
    if (this.opened) return this.failed(message, stack);

    const where = /\(?(app:\d+:\d+)/.exec(stack ?? '')?.[1];
    const certain = isCertain(message, this.host.limited());
    this.blames(certain, 'An error that may come from the check itself.');
    this.threwNow.push(
      `the app THREW: ${brief(explained(message), NOTE_CHARS)}${where ? ` (${where})` : ''}${certain ? '' : '. Maybe only in this check.'}`,
    );
  }

  protected says(how: 'logged' | 'told the person', text: string): void {
    if (how === 'told the person') this.told.push(text);
    else if (text.includes(CHECK_NO_DATA_MESSAGE) || this.logged.has(text))
      return;
    else this.logged.add(text);

    this.asides.push(`the app ${how}: ${brief(explained(text), NOTE_CHARS)}`);
  }

  private dismisses(what: string) {
    this.asides.push(
      `the app asked something with ${brief(what, 80)}, which this check closes without an answer`,
    );
    this.couldNotTell.add(`What happens after ${brief(what, 80)}.`);
  }
}

interface TryProblem {
  message: string;
  stack?: string;
  /** Whether it is the app's own fault. */
  certain: boolean;
}

const TOO_LATE: TryProblem = {
  message: 'the try was stopped, as it may take 2 minutes at most',
  certain: false,
};

function problemOpening(
  { message, stack, certain }: TryProblem,
  intro: string,
): TryReport {
  return {
    tried: certain ? 'failed' : 'unknown',
    steps: [],
    error: `${intro}${message}${stack ? `\n${brief(stack, NOTE_CHARS)}` : ''}`,
  };
}

/** One step per thing to do: a model may put what it expects with what it
 *  does, which can only mean one order. */
function inOrder(step: TryStep): TryStep[] {
  // `"type": "text"` with a `text` next to it is the kind of field.
  const type = (step.into !== undefined && step.text) || step.type;

  return [
    ...(type !== undefined ? [{ type, into: step.into }] : []),
    ...(step.press !== undefined ? [{ press: step.press }] : []),
    ...(step.key !== undefined ? [{ key: step.key }] : []),
    ...(step.drag !== undefined ? [{ drag: step.drag, to: step.to }] : []),
    ...(step.wait !== undefined ? [{ wait: step.wait }] : []),
    ...(step.reopen ? [{ reopen: true }] : []),
    ...(step.see !== undefined ? [{ see: step.see }] : []),
  ];
}

function mistakeIn(given: TryStep[]): string | undefined {
  const empty = given.findIndex(step => inOrder(step).length === 0);
  if (given.length === 0 || empty >= 0)
    return `Nothing was tried. ${given.length ? `Step ${empty + 1} says nothing to do` : 'There are no steps'}. Example: [{"type":"Oma","into":"Name"},{"press":"Save"},{"reopen":true},{"see":"Oma"}]`;
}

function nameOf(step: TryStep): string {
  return Object.entries(step)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) =>
      value === true ? key : `${key} ${JSON.stringify(brief(value, 60))}`,
    )
    .join(' ');
}

const leftOut = (count: number) =>
  count > 0 ? [`Stopped here: ${count} more not tried.`] : [];

const plain = (text: string) => text.replace(/\s+/g, ' ').trim().toLowerCase();

const { name, shortname, parent, isA, classtype } = core.properties;
const HIDDEN = [parent, isA, 'https://atomicdata.dev/properties/createdAt'];

/** The rows of each table as a person would read them, the last ones only. */
export function savedIn(
  { data, resources }: CheckedApp,
  made: Record<string, Record<string, unknown>>,
): Record<string, unknown> {
  const all: Record<string, Record<string, unknown>> = {
    ...resources,
    ...made,
  };
  const titleOf = (subject: string) =>
    String(all[subject]?.[name] ?? all[subject]?.[shortname] ?? 'a row');

  const shown = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(shown).join(', ');
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    const text = typeof value === 'string' ? value : JSON.stringify(value);

    return text in all ? titleOf(text) : brief(text, VALUE_CHARS);
  };

  const rowsOf = (table: string) => {
    const rows = Object.values(made).filter(row => row[parent] === table);
    if (rows.length === 0) return 'no rows';

    return {
      rows: rows.length,
      [rows.length > MOST_ROWS ? `last ${MOST_ROWS}` : 'values']: rows
        .slice(-MOST_ROWS)
        .map(row =>
          Object.fromEntries(
            Object.entries(row)
              .filter(([property]) => !HIDDEN.includes(property))
              .slice(0, MOST_COLUMNS)
              .map(([property, value]) => [
                property === name ? 'name' : titleOf(property),
                shown(value),
              ]),
          ),
        ),
    };
  };

  const tables = new Set([
    ...(data ? [data.table] : []),
    ...Object.values(data?.tables ?? {}).map(each => each.table),
  ]);
  const elsewhere = Object.values(made).filter(
    row => !tables.has(String(row[parent])),
  ).length;

  return {
    ...Object.fromEntries(
      [...tables]
        .filter(table => resources[table]?.[classtype])
        .map(table => [titleOf(table), rowsOf(table)]),
    ),
    ...(elsewhere > 0
      ? { 'not in one of its tables': `${elsewhere} resources` }
      : {}),
  };
}
