// @wc-ignore-file
/**
 * Uses an app once it is open: says what it shows, then presses its buttons.
 *
 * Runs inside the frame of a check and nowhere else, as nothing outside a
 * null-origin frame can reach its buttons. It is added to the store client
 * (`CHECK_CLIENT` in `appCheck.ts`), hears the host as that does, and leaves
 * reporting errors to the page shell, whose messages take the same way in the
 * same order: an error belongs to the last button that was announced.
 */

const BUTTONS =
  'button, [role="button"], input[type="button"], input[type="submit"]';
/** Enough for what an app is made of, few enough for a board of squares. */
const MAX_PRESSES = 20;
const MAX_MS = 5000;
/** How long the work of one press may take. */
const SETTLE_MS = 1000;

export function driveCheck({ listen, post, isWaiting }) {
  // Never shown to the person. The frame of a check may not open them either.
  window.alert = () => undefined;
  window.confirm = () => true;
  window.prompt = () => null;
  window.open = () => null;

  let waited = () => undefined;

  /** Until the app is done with its requests. The host is the clock: timers
   *  in a frame that is out of sight can be slowed down. */
  const settle = async () => {
    const until = performance.now() + SETTLE_MS;

    do
      await new Promise(resolve => {
        waited = resolve;
        post({ type: '__atomic_check_wait' });
      });
    while (isWaiting() && performance.now() < until);
  };

  const pressed = new WeakSet();
  const names = new Set();
  /** Presses per look, so the squares of a board do not come first and last. */
  const kinds = new Map();

  /** The buttons that were not pressed yet, by a name that survives when an
   *  app draws itself again: the label, and which one of that label it is. */
  function left() {
    const seen = new Map();

    return [...document.querySelectorAll(BUTTONS)]
      .filter(isUsable)
      .map(element => {
        const label = labelOf(element);
        const nth = (seen.get(label) ?? 0) + 1;
        seen.set(label, nth);

        return {
          element,
          name: nth > 1 ? `${label} (${nth})` : label,
          kind: `${element.tagName} ${element.getAttribute('class') ?? ''}`,
        };
      })
      .filter(({ element, name }) => !pressed.has(element) && !names.has(name));
  }

  async function use() {
    await settle();
    post({ type: '__atomic_check_shows', text: document.body.innerText });
    const until = performance.now() + MAX_MS;
    let presses = 0;
    let next;

    while (presses < MAX_PRESSES && performance.now() < until) {
      next = left();
      if (next.length === 0) break;

      const times = ({ kind }) => kinds.get(kind) ?? 0;
      const button = next.reduce((a, b) => (times(b) < times(a) ? b : a));
      kinds.set(button.kind, times(button) + 1);
      pressed.add(button.element);
      names.add(button.name);
      presses++;
      post({ type: '__atomic_check_pressing', label: button.name });
      // What a handler throws goes to the window, not to here.
      button.element.click();
      await settle();
    }

    post({ type: '__atomic_check_done', left: left().length });
  }

  listen(message => {
    if (message?.type === '__atomic_check_use') void use();
    if (message?.type === '__atomic_check_waited') waited();
  });
}

function isUsable(element) {
  return (
    !element.matches(':disabled, [aria-disabled="true"]') &&
    element.getClientRects().length > 0 &&
    getComputedStyle(element).visibility !== 'hidden'
  );
}

function labelOf(element) {
  const label =
    element.getAttribute('aria-label') ||
    element.innerText ||
    element.value ||
    element.title ||
    '';

  return label.replace(/\s+/g, ' ').trim().slice(0, 40) || 'without a label';
}
