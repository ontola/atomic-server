// @wc-ignore-file
import type { FrameSession } from '@helpers/extensions/FrameBridge';
import { isEvalRefusal, NO_EVAL } from '@helpers/evalRefusal';
import { CHECK_NO_DATA_MESSAGE, newCheckHost } from './checkBridge';
import type { CheckedApp } from './checkBridge';
import type { CheckHost } from './checkAnswers.js';
import type { HostRequest } from './hostStore';
import CHECK_CLOCK_SOURCE from './checkClock.js?raw';
import CHECK_DRIVER_SOURCE from './checkDriver.js?raw';
import VIEW_CLIENT_SOURCE from './viewClient.js?raw';

/** The store client of a frame that is being checked. `opening`: which time in
 *  a row the app is opened. */
export const checkClient = ({
  opening = 1,
}: FrameCheck) => `${VIEW_CLIENT_SOURCE}
${CHECK_CLOCK_SOURCE}
${CHECK_DRIVER_SOURCE}
driveCheck({
  listen: listener => hostListeners.add(listener),
  post,
  isWaiting: () => pending.size > 0,
  clock: checkClock(${opening}),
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

export type AppVerdict =
  | ({ verdict: 'renders'; children: number } & AppUse)
  | ({ verdict: 'broken'; message: string; stack?: string } & Partial<AppUse>)
  | { verdict: 'unknown'; message: string };

/** Runs an app instead of a person: hears all that its frame says. */
export interface FrameCheck {
  opening?: number;
  /** It never got as far as running, or threw while opening. */
  failed(message: string, stack?: string): void;
  /** `session` answers in the wire format of `data`. */
  handle(data: Record<string, unknown>, session: FrameSession): void;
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
}

/**
 * One check of one app: hears everything its frame says, answers what it asks
 * and comes to a verdict. Nothing the frame says goes anywhere else.
 */
export class AppCheck implements FrameCheck {
  private host: CheckHost;
  private session: FrameSession | undefined;
  private timer: ReturnType<typeof setTimeout>;
  private children: number | undefined;
  private pressing: string | undefined;
  private failures: { message: string; stack?: string }[] = [];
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
    this.host = newCheckHost(known, subject =>
      // After the answer to the write that did it.
      setTimeout(() => this.session?.post({ __atomicChanged: subject })),
    );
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

  public handle(data: Record<string, unknown>, session: FrameSession): void {
    switch (data.type) {
      case '__atomic_plugin_error':
        this.error(
          String(data.message ?? 'Something went wrong.'),
          typeof data.stack === 'string' ? data.stack : undefined,
        );

        return;

      case '__atomic_plugin_console':
        this.says('logged', data.message);

        return;

      case '__atomic_check_told':
        this.says('told the person', data.text);

        return;

      case '__atomic_plugin_rendered':
        this.opened(Number(data.children) || 0, session);

        return;

      case '__atomic_check_shows':
        this.use.shows = brief(data.text, SHOWS_CHARS);

        return;

      case '__atomic_check_wait':
        setTimeout(
          () => session.post({ type: '__atomic_check_waited' }),
          PRESS_MS,
        );

        return;

      case '__atomic_check_pressing':
        this.pressing = brief(data.label, 60);
        this.use.pressed++;

        return;

      case '__atomic_check_done':
        this.use.left = Number(data.left) || 0;
        this.use.hidden = labels(data.hidden);
        this.use.disabled = labels(data.disabled);
        if (data.style) this.use.style = String(data.style);
        this.finishUse();

        return;
    }

    if (data.__atomic !== true) return;
    this.session = session;

    if (data.op === 'toast') this.says('told the person', data.text);
    session.post(this.host.answer(data as unknown as HostRequest));
  }

  private opened(children: number, session: FrameSession): void {
    if (this.children !== undefined) return;
    this.children = children;
    clearTimeout(this.timer);
    // It may stop answering, as when a button takes it to another page.
    this.timer = setTimeout(() => this.finishUse(), USE_MS);
    if (children === 0) this.finishUse();
    else session.post({ type: '__atomic_check_use' });
  }

  private error(message: string, stack?: string): void {
    if (this.children === undefined) {
      this.failed(message, stack);

      return;
    }

    const said = this.where('threw', message);
    if (isCertain(message, this.host.limited()))
      this.failures.push({ message: said, stack });
    else keep(this.use.unsure, said);
  }

  private says(how: string, message: unknown): void {
    const text = String(message ?? '').trim();
    if (text && !text.includes(CHECK_NO_DATA_MESSAGE))
      keep(this.use.said, this.where(how, text));
  }

  private where(how: string, message: string): string {
    return `${this.pressing === undefined ? 'After opening, the app' : `Pressing "${this.pressing}"`} ${how}: ${brief(explained(message), MESSAGE_CHARS)}`;
  }

  private finishUse(): void {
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
    this.settle(verdict);
  }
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

export function brief(value: unknown, chars: number): string {
  const text = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();

  return text.length > chars
    ? `${text.slice(0, chars)}… (cut off here, ${text.length - chars} more characters)`
    : text;
}
