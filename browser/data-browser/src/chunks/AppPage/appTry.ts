// @wc-ignore-file
import type { FrameSession } from '@helpers/extensions/FrameBridge';
import { CHECK_NO_DATA_MESSAGE } from './checkBridge';
import type { CheckedApp } from './checkBridge';
import {
  CheckedFrame,
  OPEN_MS,
  explained,
  isCertain,
  verdictOfFailure,
  type FrameCheck,
} from './appCheck';
import {
  TrySteps,
  type Stepped,
  type TryProblem,
  type TryReport,
  type TryStep,
} from './appTrySteps.js';

export { savedIn } from './appTrySteps.js';
export type { TryReport, TryStep } from './appTrySteps.js';

/** How long the app may take to answer to one step. */
const STEP_MS = 8000;
/** How long all of it may take: the next check waits for this one. */
const MOST_MS = 120_000;

/** Atomic's own windows, which a check closes at once. */
const DISMISSED = ['menu', 'pickResource', 'pickFile'];
const NOTE =
  'Tell the user only what these steps showed, and what you did not try. The rows in `saved` were only in this try and are gone: nothing went into the drive, so there is nothing to clean up. Test with try_app alone.';
const NEXT =
  'Do not say it works yet. Is the app wrong? Fix it with `edits` in update_app and try again. Is only the label or text in your step wrong? Change the step. If you stop here, tell the user what does not work.';

/**
 * Takes a few steps in an app and says what came of each (`appTrySteps.js`),
 * so that the model that wrote the app can see whether it does what was asked.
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
  private taker: TrySteps;

  public constructor(
    known: CheckedApp,
    steps: TryStep[],
    /** Puts the app in a new frame that talks to this. */
    private show: (frame: FrameCheck) => void,
  ) {
    super(known);
    this.taker = new TrySteps({
      steps,
      known,
      host: this.host,
      frame: {
        open: () => this.open(),
        ask: step => this.ask(step),
        pause: ms => new Promise(resolve => setTimeout(resolve, ms)),
        now: () => Date.now(),
        silence: () => 'the app did not answer for 8 seconds',
        limited: () => this.host.limited(),
      },
      words: {
        tooLate: 'the try was stopped, as it may take 2 minutes at most',
        note: NOTE,
        next: NEXT,
      },
    });
  }

  /** `signal`: the person pressed Stop. */
  public async run(signal?: AbortSignal): Promise<TryReport> {
    const stop = () => this.taker.stop();
    const timer = setTimeout(stop, MOST_MS);
    signal?.addEventListener('abort', stop);
    if (signal?.aborted) stop();

    try {
      return await this.taker.run();
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      // From here on no frame is heard.
      this.frame = undefined;
    }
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

  protected hears(data: Record<string, unknown>): void {
    if (data.type === '__atomic_check_stepped')
      this.answered?.(data as unknown as Stepped);
    if (data.type === '__atomic_check_dismissed')
      this.taker.dismisses(String(data.what));
    if (data.__atomic === true && DISMISSED.includes(String(data.op)))
      this.taker.dismisses(`store.ui.${data.op}()`);
    if (data.__atomic === true && data.op === 'confirm')
      this.taker.agrees(String(data.title));
  }

  protected rendered(_children: number, session: FrameSession): void {
    this.session = session;
    this.opened?.();
  }

  protected threw(message: string, stack?: string): void {
    if (this.opened) return this.failed(message, stack);
    this.taker.threw(explained(message), {
      where: /\(?(app:\d+:\d+)/.exec(stack ?? '')?.[1],
      certain: isCertain(message, this.host.limited()),
    });
  }

  protected refused(call: string, message: string): void {
    this.taker.refused(call, message);
  }

  protected says(how: 'logged' | 'told the person', text: string): void {
    if (how === 'told the person') this.taker.tells(explained(text));
    else if (!text.includes(CHECK_NO_DATA_MESSAGE))
      this.taker.logs(explained(text));
  }
}
