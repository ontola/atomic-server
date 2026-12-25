/**
 * Tells the server that hosts an app what went wrong in it, for the app's
 * author (`app errors` in the agent shell). Nobody is shown anything, and
 * nothing else is told: that server already has the app and the drive.
 */

export interface ReportedError {
  /** While opening, while using it, or logged with `console.error`. */
  phase: 'load' | 'runtime' | 'console';
  message: string;
  stack?: string;
}

/**
 * How long errors are collected before they are sent, doubled after each time:
 * an app that fails in a loop says the same thing over and over.
 */
const COLLECT_MS = 2000;
/** Different errors reported per opened frame. */
const MOST = 20;
const MESSAGE_CHARS = 1000;
const STACK_CHARS = 4000;

/**
 * Collects errors for a moment and sends each different one once, with how
 * often it came. After {@link MOST} different ones, or when sending fails, it
 * stops: an error report is never worth a retry.
 */
export function appErrorReporter(
  send: (errors: (ReportedError & { count: number })[]) => Promise<unknown>,
) {
  const seen = new Set<string>();
  let waiting = new Map<string, ReportedError & { count: number }>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wait = COLLECT_MS;
  let stopped = false;

  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    if (waiting.size === 0 || stopped) return;

    const errors = [...waiting.values()];
    waiting = new Map();
    wait *= 2;
    send(errors).catch(() => {
      stopped = true;
    });
  };

  return {
    report({ phase, message, stack }: ReportedError) {
      const key = `${phase}\n${message}`;
      const known = waiting.get(key);

      if (known) {
        known.count++;

        return;
      }

      // One that was sent before may go again, so the author sees that it keeps
      // coming; a new one only while there is room.
      if (stopped || (!seen.has(key) && seen.size >= MOST)) return;
      seen.add(key);
      waiting.set(key, {
        phase,
        message: message.slice(0, MESSAGE_CHARS),
        stack: stack?.slice(0, STACK_CHARS),
        count: 1,
      });
      timer ??= setTimeout(flush, wait);
    },
    /** Sends what is waiting now: the frame goes away. */
    flush,
  };
}
