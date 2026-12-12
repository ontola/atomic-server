import * as Sentry from '@sentry/react';
import toast from 'react-hot-toast';
import {
  isLoroTrap,
  LoroUnavailableError,
  markLoroPoisoned,
  onLoroPoisoned,
  type LoroPoisoning,
} from '@tomic/react';
import { Row } from '@tomic/ui/components/Row';
import { Button } from '@tomic/ui/components/Button';

/**
 * When the page's Loro engine traps, every later Loro call traps too, so the
 * tab can no longer apply incoming changes or save edits. `@tomic/lib` notes
 * the first trap it sees in a Loro call; this module also catches traps that
 * escaped other calls (an editor plugin, a render), asks the person to reload
 * once, and reports the crash to Sentry once instead of once per later call.
 */

const TOAST_ID = 'loro-crashed';
/** Tag on the one Sentry event this module sends for a crash. */
const REPORTED_TAG = 'loroCrash';

function LoroCrashMessage() {
  return (
    <Row wrapItems center>
      <span>
        This tab ran into an error and can no longer save changes. Reload the
        page to continue.
      </span>
      <Button subtle onClick={() => window.location.reload()}>
        Reload
      </Button>
    </Row>
  );
}

/** The reload prompt. One at a time, and it stays until the page reloads. */
export function showLoroCrashPrompt(): void {
  toast.error(<LoroCrashMessage />, { id: TOAST_ID, duration: Infinity });
}

function reportLoroCrash(poisoning: LoroPoisoning): void {
  if (!Sentry.isEnabled()) return;

  const error =
    poisoning.error instanceof Error
      ? poisoning.error
      : new Error(String(poisoning.error));

  Sentry.captureException(error, {
    tags: {
      [REPORTED_TAG]: 'true',
      ...(poisoning.op && { loroOp: poisoning.op }),
      ...(poisoning.panic && { wasmPanic: poisoning.panic.slice(0, 200) }),
    },
  });
}

/** Whether a Sentry event is a Loro trap (or a call skipped after one). */
function isLoroCrashEvent(
  event: Sentry.Event,
  original: unknown,
): 'trap' | 'skipped' | undefined {
  if (original instanceof LoroUnavailableError) return 'skipped';
  if (isLoroTrap(original)) return 'trap';

  const values = event.exception?.values ?? [];

  if (values.some(v => v.type === /* @wc-ignore */ 'LoroUnavailableError'))
    return 'skipped';

  const trapped = values.some(
    v =>
      v.type === /* @wc-ignore */ 'RuntimeError' &&
      v.stacktrace?.frames?.some(f =>
        /loro[_-]wasm|loro-crdt/i.test(`${f.filename ?? ''} ${f.module ?? ''}`),
      ),
  );

  return trapped ? 'trap' : undefined;
}

/**
 * Pure: what to do with a Sentry event. The one report this module made
 * passes, every other Loro trap is dropped, and a trap that reaches Sentry
 * first marks Loro as crashed (which makes that report).
 */
export function filterLoroCrashEvent(
  event: Sentry.Event,
  original: unknown,
  mark: (error: unknown) => void = markLoroPoisoned,
): Sentry.Event | null {
  if (event.tags?.[REPORTED_TAG]) return event;

  const kind = isLoroCrashEvent(event, original);

  if (!kind) return event;

  if (kind === 'trap')
    mark(original ?? new Error(/* @wc-ignore */ 'Loro trapped'));

  return null;
}

let watching = false;

/** Start watching for a crashed Loro engine. Safe to call more than once. */
export function watchForLoroCrash(): void {
  if (watching) return;

  watching = true;

  onLoroPoisoned(poisoning => {
    showLoroCrashPrompt();
    reportLoroCrash(poisoning);
  });

  Sentry.addEventProcessor((event, hint) =>
    filterLoroCrashEvent(event, hint.originalException),
  );

  // Errors Sentry is not set up to see (no DSN) still have to bring up the
  // prompt.
  window.addEventListener('error', e => {
    if (isLoroTrap(e.error)) markLoroPoisoned(e.error);
  });
  window.addEventListener('unhandledrejection', e => {
    if (isLoroTrap(e.reason)) markLoroPoisoned(e.reason);
  });
}
