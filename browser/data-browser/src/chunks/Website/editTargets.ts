// @wc-ignore-file
import { EDIT } from './buildWebsite';

/** Something on a page that a click in edit mode is for. */
export type EditTarget =
  | { kind: 'text'; element: HTMLElement; node: Text; number: number }
  | {
      kind: 'field';
      element: HTMLElement;
      subject: string;
      property: string;
    }
  | { kind: 'document'; element: HTMLElement; subject: string }
  /** Changed in Atomic itself: a picture, a date, an option. */
  | { kind: 'open'; element: HTMLElement; subject: string };

/** All of them: what one of `EDIT` is on. */
const ANY = Object.values(EDIT)
  .map(name => `[${name}]`)
  .join();

function targetsOf(element: HTMLElement): EditTarget[] {
  const document = element.getAttribute(EDIT.document);
  if (document) return [{ kind: 'document', element, subject: document }];

  const subject = element.getAttribute(EDIT.resource);

  if (subject) {
    const property = element.getAttribute(EDIT.property);

    return [
      property
        ? { kind: 'field', element, subject, property }
        : { kind: 'open', element, subject },
    ];
  }

  return (element.getAttribute(EDIT.text) ?? '')
    .split(' ')
    .filter(Boolean)
    .flatMap(entry => {
      const [child, number] = entry.split(':').map(Number);
      const node = element.childNodes[child];

      return node?.nodeType === Node.TEXT_NODE
        ? [{ kind: 'text' as const, element, node: node as Text, number }]
        : [];
    });
}

export const editTargets = (doc: Document): EditTarget[] =>
  [...doc.querySelectorAll<HTMLElement>(ANY)].flatMap(targetsOf);

export const sameTarget = (a?: EditTarget, b?: EditTarget): boolean =>
  a === b ||
  (!!a &&
    !!b &&
    a.element === b.element &&
    (a.kind !== 'text' || b.kind !== 'text' || a.node === b.node));

function rangeOf(target: EditTarget): Element | Range {
  if (target.kind !== 'text') return target.element;
  const range = target.element.ownerDocument.createRange();
  range.selectNodeContents(target.node);

  return range;
}

/** Where it is, seen from the frame. */
export const targetRect = (target: EditTarget): DOMRect =>
  rangeOf(target).getBoundingClientRect();

/** Room around a text where it still takes the click. */
const NEAR = 6;

/** The target at a point of the frame. */
export function targetAt(
  doc: Document,
  x: number,
  y: number,
): EditTarget | undefined {
  for (const element of doc.elementsFromPoint(x, y)) {
    const whole = element.closest<HTMLElement>(
      `[${EDIT.document}], [${EDIT.resource}]`,
    );
    if (whole) return targetsOf(whole)[0];

    const texts = targetsOf(element as HTMLElement);
    const near = texts.find(target =>
      [...rangeOf(target).getClientRects()].some(
        rect =>
          x >= rect.left - NEAR &&
          x <= rect.right + NEAR &&
          y >= rect.top - NEAR &&
          y <= rect.bottom + NEAR,
      ),
    );
    if (near) return near;
    // All there is in a button or a line of text.
    if (texts.length === 1 && !element.firstElementChild) return texts[0];
    if (isOpaque(element)) return undefined;
  }

  return undefined;
}

/** What is behind it cannot be seen. */
function isOpaque(element: Element): boolean {
  const { backgroundColor, backgroundImage } =
    element.ownerDocument.defaultView!.getComputedStyle(element);

  return (
    backgroundImage !== 'none' ||
    !/^transparent$|^rgba\(.*, 0\)$|\/ 0\)$/.test(backgroundColor)
  );
}

/** Scrolls what is under the pointer, when that is not the page as a whole. */
export function scrollWithin(
  doc: Document,
  x: number,
  y: number,
  deltaX: number,
  deltaY: number,
): boolean {
  const view = doc.defaultView!;
  const sideways = Math.abs(deltaX) > Math.abs(deltaY);

  for (
    let element = doc.elementFromPoint(x, y);
    element && element !== doc.body && element !== doc.documentElement;
    element = element.parentElement
  ) {
    const style = view.getComputedStyle(element);
    if (!/auto|scroll/.test(sideways ? style.overflowX : style.overflowY))
      continue;
    const before = [element.scrollLeft, element.scrollTop];
    element.scrollBy({ left: deltaX, top: deltaY, behavior: 'instant' });
    if (before[0] !== element.scrollLeft || before[1] !== element.scrollTop)
      return true;
  }

  return false;
}

/** Makes room for the whole page, which the app scrolls. */
export function fitSheet(sheet: HTMLElement, height: number | undefined) {
  sheet.style.height = height === undefined ? '' : `${height}px`;
}

/** Brings the page to where the app has scrolled. */
export function scrollPage(frame: HTMLIFrameElement, scroller: HTMLElement) {
  frame.contentWindow?.scrollTo({
    top: scroller.scrollTop,
    behavior: 'instant',
  });
}
