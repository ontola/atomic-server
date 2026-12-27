// @wc-ignore-file
import type { FrameSession } from '@helpers/extensions/FrameBridge';
import { isEvalRefusal, NO_EVAL } from '@helpers/evalRefusal';
import { CHECK_NO_DATA_MESSAGE, newCheckHost } from './checkBridge';
import type { CheckedApp } from './checkBridge';
import { brief } from './appTrySteps.js';
import {
  isAboutExample,
  isUnknownColumn,
  type CheckHost,
  type SeenRows,
} from './checkAnswers.js';
import type { HostRequest } from './hostStore';
import CHECK_CLOCK_SOURCE from './checkClock.js?raw';
import CHECK_FORM_SOURCE from './checkForm.js?raw';
import CHECK_DRIVER_SOURCE from './checkDriver.js?raw';
import VIEW_CLIENT_SOURCE from './viewClient.js?raw';

/** The store client of a frame that is being checked. `opening`: which time in
 *  a row the app is opened. */
export const checkClient = ({
  opening = 1,
  fillsInForms = false,
}: FrameCheck) => `${VIEW_CLIENT_SOURCE}
${CHECK_CLOCK_SOURCE}
${CHECK_DRIVER_SOURCE}
${CHECK_FORM_SOURCE}
isCheck = true;
drawForm = checkForm({ send, fillsIn: ${fillsInForms} });
onListed = list => post({ type: '__atomic_check_listed', ...list });
onRefused = (call, message) =>
  post({ type: '__atomic_check_refused', call, message });
driveCheck({
  listen: listener => hostListeners.add(listener),
  post,
  isWaiting: () => pending.size > 0,
  clock: checkClock(${opening}),
  onStaged: listener => (onStaged = listener),
  nameOf: property => columnNames.get(property) ?? property,
});
`;

/**
 * How long an app may take to open, and then to have its buttons pressed.
 *
 * An app that has not rendered in this long is not necessarily broken, so the
 * verdict says "could not tell", never "failed". Reporting a slow app as
 * broken would send a model off rewriting code that works.
 */
export const OPEN_MS = 8000;
const USE_MS = 8000;

/** What the driver waits at least for each press to take effect. */
export const PRESS_MS = 40;

/** Enough for the results of a test a model wrote into its app. */
const SHOWS_CHARS = 1200;
/** Enough for an error that lists the options of a column. */
const MESSAGE_CHARS = 800;
/** Of each thing that is reported: a model needs a few, not all. */
const MOST = 3;
const MOST_LABELS = 5;

export type AppVerdict = (
  | ({ verdict: 'renders'; children: number } & AppUse)
  | ({ verdict: 'broken'; message: string; stack?: string } & Partial<AppUse>)
  | { verdict: 'unknown'; message: string }
) & {
  /** Tables whose rows were made up for this check. */
  madeUp?: string[];
  /** Tables it wrote to that the person is asked about first. */
  asksFor?: string[];
  /** What went wrong when it was opened with made-up rows in its own tables. */
  withRows?: string;
  /** What it was seen doing with the rows of its tables. */
  seen?: SeenRows[];
};

/** Runs an app instead of a person: hears all that its frame says. */
export interface FrameCheck {
  opening?: number;
  /** Saves an example in each form of the host, instead of showing the form. */
  fillsInForms?: boolean;
  /** It never got as far as running, or threw while opening. */
  failed(message: string, stack?: string): void;
  /** `session` answers in the wire format of `data`. */
  handle(data: Record<string, unknown>, session: FrameSession): void;
}

/**
 * What an app that is checked says and asks, whoever uses it: `AppCheck`
 * presses its buttons, `AppTry` takes the steps of a model. Nothing the frame
 * says goes anywhere else.
 */
export abstract class CheckedFrame implements FrameCheck {
  protected host: CheckHost;
  /** Of its last request: a change is told in the wire format of those. */
  private requests: FrameSession | undefined;

  protected constructor(known: CheckedApp) {
    this.host = newCheckHost(known, subject =>
      // After the answer to the write that did it.
      setTimeout(() => this.requests?.post({ __atomicChanged: subject })),
    );
  }

  /** The tables of the person it changed, had it been for real. */
  public changes(): string[] {
    return this.host.changes();
  }

  /** Whether it looks for rows of its own. */
  public usesOwn(): boolean {
    return this.host.usesOwn();
  }

  public abstract failed(message: string, stack?: string): void;
  protected abstract rendered(children: number, session: FrameSession): void;
  protected abstract threw(message: string, stack?: string): void;
  protected abstract says(
    how: 'logged' | 'told the person',
    text: string,
  ): void;
  /** Atomic refused a call. The app may have caught the error. */
  protected abstract refused(call: string, message: string): void;
  /** Anything else it says, and all it asks. */
  protected abstract hears(data: Record<string, unknown>): void;

  public handle(data: Record<string, unknown>, session: FrameSession): void {
    switch (data.type) {
      case '__atomic_plugin_error':
        return this.threw(
          String(data.message ?? 'Something went wrong.'),
          typeof data.stack === 'string' ? data.stack : undefined,
        );

      case '__atomic_plugin_console':
        return this.says('logged', String(data.message));

      case '__atomic_check_told':
        return this.says('told the person', String(data.text));

      case '__atomic_plugin_rendered':
        return this.rendered(Number(data.children) || 0, session);

      case '__atomic_check_refused':
        if (!String(data.message).includes(CHECK_NO_DATA_MESSAGE))
          this.refused(String(data.call), String(data.message));

        return;

      case '__atomic_check_listed':
        return this.host.listed(data);

      case '__atomic_check_wait':
        setTimeout(
          () => session.post({ type: '__atomic_check_waited' }),
          PRESS_MS,
        );

        return;
    }

    this.hears(data);
    if (data.__atomic !== true) return;
    this.requests = session;
    if (data.op === 'toast') this.says('told the person', String(data.text));
    session.post(this.host.answer(data as unknown as HostRequest));
  }
}

/** A value that was set, but not saved. `past`: something was pressed since. */
export interface Unsaved {
  what: string;
  past: boolean;
}

/** From `styleMistake` in `checkDriver.js`. */
interface StyleMistake {
  message: string;
  certain?: boolean;
}

/** How using it went. */
interface AppUse {
  /** Its visible text, once open. */
  shows: string;
  /** How many buttons were pressed, and how many were not. */
  pressed: number;
  left: number;
  /** What went wrong because of the check itself, or may have. */
  unsure: string[];
  /** What it told the person or the console meanwhile. */
  said: string[];
  /** Labels of buttons that could not be pressed at any moment. */
  hidden: string[];
  disabled: string[];
  /** Why its styles seem to do nothing, if so. */
  style?: string;
  /** An id that it showed to the person. */
  id?: string;
  /** Values that were set some presses ago and never saved. */
  unsaved?: string[];
}

/** One check of one app, which comes to a verdict. */
export class AppCheck extends CheckedFrame {
  public readonly fillsInForms = true;
  private timer: ReturnType<typeof setTimeout>;
  private children: number | undefined;
  private pressing: string | undefined;
  private failures: { message: string; stack?: string }[] = [];
  /** What was refused, and all it threw: the same is said once. */
  private refusals: { message: string; said: string }[] = [];
  private thrown: string[] = [];
  private use: AppUse = {
    shows: '',
    pressed: 0,
    left: 0,
    unsure: [],
    said: [],
    hidden: [],
    disabled: [],
  };

  public constructor(
    known: CheckedApp,
    private settle: (verdict: AppVerdict) => void,
  ) {
    super(known);
    this.timer = setTimeout(
      () =>
        this.finish({
          verdict: 'unknown',
          message:
            'The app had not finished rendering after 8 seconds. It may be slow rather than broken.',
        }),
      OPEN_MS,
    );
  }

  public failed(message: string, stack?: string): void {
    this.finish(verdictOfFailure(message, stack, this.host.limited()));
  }

  protected hears(data: Record<string, unknown>): void {
    switch (data.type) {
      case '__atomic_check_shows':
        this.use.shows = brief(data.text, SHOWS_CHARS);
        // It may draw after view() is done, as when it does not await that.
        this.children ||= Number(data.children) || 0;

        return;

      case '__atomic_check_pressing':
        this.pressing = brief(data.label, 60);
        this.use.pressed++;

        return;

      case '__atomic_check_done':
        this.use.left = Number(data.left) || 0;
        this.use.hidden = labels(data.hidden);
        this.use.disabled = labels(data.disabled);
        if (typeof data.id === 'string') this.use.id = data.id;
        this.looks(data.style as StyleMistake | undefined);
        for (const { what, past } of (data.unsaved ?? []) as Unsaved[])
          if (past) keep((this.use.unsaved ??= []), brief(what, 100));
        this.finishUse();
    }
  }

  /** An app whose every style misses what it is for is not what was asked. */
  private looks(mistake?: StyleMistake): void {
    if (mistake?.certain) this.failures.push({ message: mistake.message });
    else this.use.style = mistake?.message;
  }

  protected rendered(children: number, session: FrameSession): void {
    if (this.children !== undefined) return;
    this.children = children;
    clearTimeout(this.timer);
    // It may stop answering, as when a button takes it to another page.
    this.timer = setTimeout(() => this.finishUse(), USE_MS);
    session.post({ type: '__atomic_check_use' });
  }

  protected threw(message: string, stack?: string): void {
    if (this.children === undefined) {
      this.failed(message, stack);

      return;
    }

    this.thrown.push(message);
    const said = this.where('threw', message);
    if (isCertain(message, this.host.limited()))
      this.failures.push({ message: said, stack });
    else keep(this.use.unsure, said);
  }

  /** No failure: it presses buttons without filling in anything, and an app may
   *  well count on a refusal then. */
  protected refused(call: string, message: string): void {
    this.refusals.push({
      message,
      said: this.where(
        `called ${call}, which Atomic REFUSED, and caught the error`,
        message,
      ),
    });
  }

  protected says(how: string, message: string): void {
    const text = message.trim();
    if (text && !text.includes(CHECK_NO_DATA_MESSAGE))
      keep(this.use.said, this.where(how, text));
  }

  private where(how: string, message: string): string {
    return `${this.pressing === undefined ? 'After opening, the app' : `Pressing "${this.pressing}"`} ${how}: ${brief(explained(message), MESSAGE_CHARS)}`;
  }

  private finishUse(): void {
    for (const { message, said } of this.refusals)
      if (!this.thrown.some(each => each.includes(message)))
        keep(this.use.said, said);
    const [first] = this.failures;
    const messages = [...new Set(this.failures.map(each => each.message))];

    this.finish(
      first
        ? {
            verdict: 'broken',
            message: messages.slice(0, MOST).join('\n'),
            stack: first.stack,
            ...this.use,
          }
        : { verdict: 'renders', children: this.children ?? 0, ...this.use },
    );
  }

  private finish(verdict: AppVerdict): void {
    clearTimeout(this.timer);
    const madeUp = this.host.madeUp();
    const asksFor = this.host.asksFor();
    this.settle({
      ...verdict,
      ...(madeUp.length ? { madeUp } : {}),
      seen: this.host.seen(),
      ...(asksFor.length ? { asksFor } : {}),
    });
  }
}

/**
 * Checks an app twice when it has rows of its own: empty, as it is now, and with
 * made-up rows in its tables. An app that only fails with rows opens today and
 * not tomorrow. The verdict is that of the first: a made-up value may be one the
 * app never writes.
 */
export async function checkEmptyAndFilled(
  known: CheckedApp,
  show: (check: FrameCheck) => void,
): Promise<{ verdict: AppVerdict; changes: string[] }> {
  const run = async (what: CheckedApp) => {
    let check!: AppCheck;
    const verdict = await new Promise<AppVerdict>(resolve => {
      check = new AppCheck(what, resolve);
      show(check);
    });

    return { check, verdict };
  };

  const { check, verdict } = await run(known);
  const changes = check.changes();
  if (verdict.verdict !== 'renders' || !check.usesOwn())
    return { verdict, changes };

  const { verdict: filled } = await run({ ...known, filled: true });

  // Which columns there are is not made up.
  if (filled.verdict === 'broken' && isUnknownColumn(filled.message))
    return { verdict: filled, changes };

  const isBroken =
    filled.verdict === 'broken' && !isAboutExample(filled.message);
  // Some of it is only there once there is a row.
  const { style, id } = filled.verdict === 'unknown' ? {} : filled;

  return {
    verdict: {
      ...verdict,
      style: verdict.style ?? style,
      id: verdict.id ?? id,
      ...(isBroken ? { withRows: filled.message } : {}),
    },
    changes,
  };
}

/** What an app that did not open means: broken, unless the check is to blame. */
export function verdictOfFailure(
  message: string,
  stack?: string,
  limited = false,
): AppVerdict {
  if (isCertain(message, limited))
    return { verdict: 'broken', message: explained(message), stack };

  return {
    verdict: 'unknown',
    message: message.includes(CHECK_NO_DATA_MESSAGE)
      ? 'The app loaded, then asked while opening for something the check does not have: data, a file or another service. So it could not tell whether the app works beyond that point. No error was found in the code that ran before it.'
      : `The app stopped while opening, but after it asked for something the check does not have, so that may be why. The error: ${message}`,
  };
}

/** An error with what is probably behind it, when the error itself does not say. */
export function explained(message: string): string {
  if (isEvalRefusal(message)) return NO_EVAL;

  return /\.(get|set|save|remove|destroy|getClasses|hasClasses) is not a function/.test(
    message,
  )
    ? `${message} (store.query and store.search give subjects, not resources. store.getRows({ table, rowClass }) or store.getMany(subjects) gives resources.)`
    : message;
}

/**
 * Whether an error is the app's own fault.
 *
 * A false alarm is expensive: a model rewrites code that worked. So an error
 * after the check could not give a true answer (`limited`) does not count,
 * unless no answer could have prevented it: a name that does not exist. Nor
 * does what a browser allows only right after a real click.
 */
export function isCertain(message: string, limited: boolean): boolean {
  if (message.includes(CHECK_NO_DATA_MESSAGE)) return false;
  if (
    /user (gesture|activation|interact)|permissions? (check|policy|denied)|fullscreen|not allowed by the user agent/i.test(
      message,
    )
  )
    return false;

  return (
    !limited ||
    isEvalRefusal(message) ||
    isUnknownColumn(message) ||
    / is not defined$|^Can't find variable: |^on[a-z]+=".* never runs: /.test(
      message,
    )
  );
}

/** A few of them, of a board with a button per square. */
function labels(value: unknown): string[] {
  const all = Array.isArray(value) ? value : [];
  const named = all.slice(0, MOST_LABELS).map(each => `"${brief(each, 60)}"`);

  return all.length > MOST_LABELS
    ? [...named, `${all.length - MOST_LABELS} more`]
    : named;
}

function keep(list: string[], text: string): void {
  if (list.length < MOST && !list.includes(text)) list.push(text);
}
