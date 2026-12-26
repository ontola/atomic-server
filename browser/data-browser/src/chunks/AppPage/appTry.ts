// @wc-ignore-file
import type { FrameSession } from '@helpers/extensions/FrameBridge';
import { core } from '@tomic/lib';
import { CHECK_NO_DATA_MESSAGE, newCheckHost } from './checkBridge';
import type { CheckedApp } from './checkBridge';
import type { CheckHost } from './checkAnswers.js';
import type { HostRequest } from './hostStore';
import {
  OPEN_MS,
  PRESS_MS,
  brief,
  explained,
  isCertain,
  verdictOfFailure,
  type FrameCheck,
} from './appCheck';

/** One thing a person would do, or look for. */
export interface TryStep {
  press?: string;
  type?: string;
  into?: string;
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
}

export const MOST_STEPS = 40;
/** How long the app may take to answer to one step. */
const STEP_MS = 8000;
/** How long a text may take to appear: an app has timers and saves things. */
const SEE_MS = 4000;
const LOOK_MS = 250;

const SHOWS_CHARS = 1000;
const NOTE_CHARS = 700;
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
export class AppTry {
  private host: CheckHost;
  private session: FrameSession | undefined;
  /** The frame that counts: an older one may still have something to say. */
  private frame: FrameCheck | undefined;
  private openings = 0;
  private opened: ((problem?: TryProblem) => void) | undefined;
  private answered: ((stepped: Stepped | undefined) => void) | undefined;
  /** What happened during the step that is being taken. */
  private threw: string[] = [];
  private asides: string[] = [];
  /** What it told the person outside its own screen, such as in a toast. */
  private told: string[] = [];
  private couldNotTell = new Set<string>();
  private failed = false;

  public constructor(
    private known: CheckedApp,
    private steps: TryStep[],
    /** Puts the app in a new frame that talks to this. */
    private show: (frame: FrameCheck) => void,
  ) {
    this.host = newCheckHost(known, subject =>
      // After the answer to the write that did it.
      setTimeout(() => this.session?.post({ __atomicChanged: subject })),
    );
  }

  public async run(): Promise<TryReport> {
    const steps = this.steps.flatMap((given, nth) =>
      inOrder(given).map(step => ({ step, nth })),
    );
    const mistake = mistakeIn(this.steps);
    if (mistake) return { tried: 'unknown', steps: [], error: mistake };

    const problem = await this.open();
    if (problem) return problemOpening(problem, 'The app does not open: ');

    const done: string[] = [];
    let last = await this.ask({});
    let looks = 0;
    this.sayWhatHappened(done);

    for (const [i, { step, nth }] of steps.entries()) {
      // As the model counts them: typing and Enter in one is one step.
      if (nth === MOST_STEPS) {
        done.push(
          `Stopped here: ${MOST_STEPS} steps is the most in one try. ${this.steps.length - nth} more not tried.`,
        );
        this.couldNotTell.add(`What the steps after ${MOST_STEPS} do.`);
        break;
      }

      this.threw = [];
      this.asides = [];
      const say = (text: string) =>
        done.push(`${i + 1}. ${nameOf(step)}: ${text}`);

      if (step.see !== undefined) {
        const { seen, now } = await this.see(step.see, last);
        last = now ?? last;

        if (seen) say(seen);
        else if (now?.canvas) {
          say('could not tell, as the check cannot read a canvas');
          this.couldNotTell.add('What is drawn on a canvas.');
        } else {
          this.failed = true;
          say(
            looks++ < MOST_LOOKS
              ? `NOT there. The app shows: ${brief(now?.text, NOTE_CHARS) || 'no text'}`
              : 'NOT there',
          );
        }

        this.sayWhatHappened(done);
        continue;
      }

      let went: Stepped | undefined;

      if (step.reopen) {
        const again = await this.open();

        if (again) {
          say(`the app does not open again: ${again.message}`);
          if (again.certain) this.failed = true;
          else this.couldNotTell.add('Why it did not open again.');
          done.push(...leftOut(steps.length - i - 1));
          last = undefined;
          break;
        }

        went = await this.ask({});
      } else went = await this.ask(step);

      if (!went || went.problem) {
        say(
          `not done, ${went?.problem ?? 'the app did not answer for 8 seconds'}`,
        );
        if (went && !went.unsure) this.failed = true;
        else this.couldNotTell.add('A step this check could not do.');
        this.sayWhatHappened(done);
        done.push(...leftOut(steps.length - i - 1));
        // It may not have answered. What it showed before says something too.
        last = went ?? last;
        break;
      }

      say(went.note ? `done (${went.note})` : 'done');
      this.sayWhatHappened(done);
      last = went;
    }

    return this.report(done, last);
  }

  /** Ends it: from here on no frame is heard. */
  public close(): void {
    this.frame = undefined;
  }

  private report(steps: string[], last: Stepped | undefined): TryReport {
    const tried = this.failed
      ? 'failed'
      : this.couldNotTell.size > 0
        ? 'unknown'
        : 'ok';

    return {
      tried,
      steps,
      ...(last ? { shows: brief(last.text, SHOWS_CHARS) || 'no text' } : {}),
      saved: savedIn(this.known, this.host.made()),
      note: 'What is in `saved` was only in this check, and the user does not see it. Test with try_app alone: rows or plugins you make to test stay in their drive.',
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

  private open(): Promise<TryProblem | undefined> {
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
          if (this.frame === frame) this.failedToOpen(message, stack);
        },
        handle: (data, session) => {
          if (this.frame === frame) this.handle(data, session);
        },
      };
      this.frame = frame;
      this.show(frame);
    });
  }

  private failedToOpen(message: string, stack?: string) {
    const verdict = verdictOfFailure(message, stack, this.host.limited());
    this.opened?.({
      message: verdict.verdict === 'renders' ? message : verdict.message,
      stack,
      certain: verdict.verdict === 'broken',
    });
  }

  private ask(step: TryStep): Promise<Stepped | undefined> {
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
      const next = await this.ask({});
      if (!next) return { seen, now };
      now = next;
    }
  }

  private sayWhatHappened(done: string[]) {
    const happened = [...new Set([...this.threw, ...this.asides])].slice(0, 3);
    for (const each of happened) done.push(`   ${each}`);
  }

  private handle(data: Record<string, unknown>, session: FrameSession): void {
    switch (data.type) {
      case '__atomic_plugin_error': {
        const message = String(data.message ?? 'Something went wrong.');
        if (this.opened)
          this.failedToOpen(
            message,
            typeof data.stack === 'string' ? data.stack : undefined,
          );
        else this.throws(message, data.stack);

        return;
      }

      case '__atomic_plugin_console':
        if (!String(data.message).includes(CHECK_NO_DATA_MESSAGE))
          this.asides.push(
            `the app logged: ${brief(explained(String(data.message)), NOTE_CHARS)}`,
          );

        return;

      case '__atomic_plugin_rendered':
        this.session = session;
        this.opened?.();

        return;

      case '__atomic_check_wait':
        setTimeout(
          () => session.post({ type: '__atomic_check_waited' }),
          PRESS_MS,
        );

        return;

      case '__atomic_check_stepped':
        this.answered?.(data as unknown as Stepped);

        return;

      case '__atomic_check_told':
        this.tells(data.text);

        return;

      case '__atomic_check_dismissed':
        this.dismisses(String(data.what));

        return;
    }

    if (data.__atomic !== true) return;
    if (data.op === 'toast') this.tells(data.text);
    if (DISMISSED.includes(String(data.op)))
      this.dismisses(`store.ui.${data.op}()`);
    session.post(this.host.answer(data as unknown as HostRequest));
  }

  private throws(message: string, stack: unknown) {
    const where = /\(?(app:\d+:\d+)/.exec(String(stack ?? ''))?.[1];
    const said = `the app THREW: ${brief(explained(message), NOTE_CHARS)}${where ? ` (${where})` : ''}`;

    if (isCertain(message, this.host.limited())) {
      this.failed = true;
      this.threw.push(said);
    } else {
      this.threw.push(`${said}. Maybe only in this check.`);
      this.couldNotTell.add('An error that may come from the check itself.');
    }
  }

  private tells(text: unknown) {
    this.told.push(String(text));
    this.asides.push(`the app told the person: ${brief(text, NOTE_CHARS)}`);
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
  return [
    ...(step.type !== undefined ? [{ type: step.type, into: step.into }] : []),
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
