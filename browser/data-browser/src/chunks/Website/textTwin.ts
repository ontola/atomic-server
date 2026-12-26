// @wc-ignore-file
import type { EditTarget } from './editTargets';

/** What decides where the letters of a text go. */
const FONT = [
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'font-stretch',
  'font-variant',
  'font-feature-settings',
  'font-variation-settings',
  'font-kerning',
  'letter-spacing',
  'word-spacing',
  'line-height',
  'text-transform',
  '-webkit-font-smoothing',
];
const BLOCK = [
  'direction',
  'text-align',
  'text-align-last',
  'text-indent',
  'text-wrap-style',
  'word-break',
  'overflow-wrap',
  'hyphens',
  'tab-size',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'border-top-width',
  'border-right-width',
  'border-bottom-width',
  'border-left-width',
];
const INLINE = [
  'vertical-align',
  'margin-left',
  'margin-right',
  'padding-left',
  'padding-right',
  'border-left-width',
  'border-right-width',
];

const HTML_SPACE = /[\t\n\f\r ]+/g;
/** Keeps the height of a line in an element without text. */
const NO_TEXT = '\u200b';

const styleOf = (element: Element, pseudo?: string) =>
  element.ownerDocument.defaultView!.getComputedStyle(element, pseudo);

function copyStyle(
  from: CSSStyleDeclaration,
  to: HTMLElement,
  names: string[],
) {
  for (const name of names)
    to.style.setProperty(name, from.getPropertyValue(name));
}

const isInline = (style: CSSStyleDeclaration) =>
  style.display === 'inline' && style.float === 'none';

/** The text of an editable element; a line break may be an element. */
export function typedText(element: Node): string {
  return [...element.childNodes]
    .map(node =>
      node.nodeName === 'BR'
        ? '\n'
        : node.nodeType === Node.TEXT_NODE
          ? (node as Text).data
          : typedText(node),
    )
    .join('')
    .replaceAll(NO_TEXT, '');
}

export interface TextTwin {
  /** What the person types in. */
  input: HTMLElement;
  /** Shows a text on the page. */
  show(text: string): void;
  /** Lays the twin over the page again. */
  place(): void;
  /** Puts the page back as it was. */
  restore(): void;
  /** It has lines of its own, which a line break in it makes. */
  isMultiline: boolean;
  /** What is typed now; undefined when that is what it was. */
  changed(): string | undefined;
}

/**
 * Makes a text of the page editable from outside its frame, where no events
 * reach the app in WebKit. `host`, an element of the app, gets the lines of
 * text around it in the same fonts and sizes, with letters that cannot be
 * seen: the cursor and the selection are the browser's own, and the letters
 * are those of the page itself, which `show` keeps up to date.
 *
 * Nothing but text and computed lengths and fonts goes from the page into the
 * app: no elements, attributes or styles that were written for the page.
 */
export function textTwin(
  host: HTMLElement,
  target: Extract<EditTarget, { kind: 'text' | 'field' }>,
  /** What is edited, when that is not the text on the page. */
  field?: { text: string; isMultiline: boolean },
): TextTwin {
  const page = target.element.ownerDocument;
  const input = document.createElement('span');
  const saved = [...target.element.childNodes];
  const savedText = target.kind === 'text' ? target.node.data : '';
  const [, before, shown, after] =
    /^([\t\n\f\r ]*)([\s\S]*?)([\t\n\f\r ]*)$/.exec(savedText)!;

  // The element that breaks the lines.
  let block: HTMLElement = target.element;
  while (block.parentElement && isInline(styleOf(block)))
    block = block.parentElement;
  const blockStyle = styleOf(block);
  // There, a text is a box of its own.
  const alone =
    /flex|grid/.test(blockStyle.display) && block === target.element;
  const keepsLines = /^(?:pre|break-spaces)/.test(blockStyle.whiteSpace);
  const isMultiline = field?.isMultiline ?? keepsLines;

  const range = page.createRange();

  const textRange = () => {
    if (target.kind !== 'text') range.selectNodeContents(target.element);
    else {
      range.setStart(target.node, before.length);
      range.setEnd(target.node, target.node.length - after.length);
    }

    return range;
  };

  const show = (text: string) => {
    if (target.kind === 'text') {
      target.node.data = before + (text || NO_TEXT) + after;

      return;
    }

    target.element.replaceChildren(
      ...(text || NO_TEXT)
        .split('\n')
        .flatMap((line, index) =>
          index > 0 ? [page.createElement('br'), line] : [line],
        ),
    );
  };

  const copyPseudo = (element: Element, pseudo: string, into: HTMLElement) => {
    const style = styleOf(element, pseudo);
    const text = /^"((?:[^"\\]|\\.)*)"$/.exec(style.content)?.[1];
    if (text === undefined || !style.display.startsWith('inline')) return;
    if (/absolute|fixed/.test(style.position)) return;
    const span = document.createElement('span');
    span.textContent = text.replace(/\\(.)/g, '$1');
    span.style.display = style.display;
    copyStyle(style, span, [...FONT, ...INLINE]);
    if (style.display !== 'inline') copyStyle(style, span, ['width', 'height']);
    into.append(span);
  };

  const copyInto = (from: Element, into: HTMLElement) => {
    copyPseudo(from, '::before', into);

    if (target.kind === 'field' && from === target.element) into.append(input);
    else
      for (const node of from.childNodes) {
        if (target.kind === 'text' && node === target.node)
          into.append(before && ' ', input, after && ' ');
        else if (node.nodeType === Node.TEXT_NODE)
          into.append((node as Text).data);
        else if (node.nodeType === Node.ELEMENT_NODE)
          copyElement(node as Element, into);
      }

    copyPseudo(from, '::after', into);
  };

  const copyElement = (element: Element, into: HTMLElement) => {
    if (element.localName === 'br')
      return into.append(document.createElement('br'));
    const style = styleOf(element);
    if (style.display === 'none' || /absolute|fixed/.test(style.position))
      return;

    if (
      isInline(style) &&
      !/^(?:img|svg|video|canvas)$/.test(element.localName)
    ) {
      const span = document.createElement('span');
      copyStyle(style, span, [...FONT, ...INLINE]);
      copyInto(element, span);

      return into.append(span);
    }

    // Only its size matters.
    const { width, height } = element.getBoundingClientRect();
    const box = document.createElement('span');
    box.style.display = style.display.startsWith('inline')
      ? 'inline-block'
      : 'block';
    copyStyle(style, box, [
      'float',
      'vertical-align',
      'margin-top',
      'margin-right',
      'margin-bottom',
      'margin-left',
    ]);
    box.style.width = `${width}px`;
    box.style.height = `${height}px`;
    into.append(box);
  };

  const editable = () => {
    try {
      input.contentEditable = 'plaintext-only';
    } catch {
      input.contentEditable = 'true';
    }
  };

  host.replaceChildren();
  Object.assign(host.style, {
    boxSizing: 'border-box',
    borderStyle: 'solid',
    borderColor: 'transparent',
    margin: '0',
    whiteSpace: keepsLines ? blockStyle.whiteSpace : 'normal',
  });
  copyStyle(blockStyle, host, [...FONT, ...BLOCK]);
  // Seen in the cursor alone.
  host.style.caretColor = styleOf(target.element).color;
  editable();
  input.textContent =
    field?.text ?? (keepsLines ? shown : shown.replace(HTML_SPACE, ' '));
  input.style.outline = 'none';
  input.style.whiteSpace = 'pre-wrap';

  if (alone) {
    host.style.padding = '0';
    host.style.borderWidth = '0';
    host.append(input);
  } else copyInto(block, host);

  let shift = [0, 0];

  const place = () => {
    const origin = host.offsetParent?.getBoundingClientRect();
    if (!origin) return;
    // The page scrolls within its frame, `host` with the whole of the page.
    const frame = page.defaultView!.frameElement!.getBoundingClientRect();
    const left = frame.left - origin.left;
    const top = frame.top - origin.top;
    const text = textRange().getBoundingClientRect();
    const box = alone ? text : block.getBoundingClientRect();
    // A little more than it needs, or rounding could move the last word.
    host.style.width = `${box.width + (alone ? 1 : 0)}px`;
    host.style.left = `${box.left + left}px`;
    host.style.top = `${box.top + top}px`;

    // Then to the pixel, wherever the page puts its lines within the box.
    host.style.translate = 'none';
    const [first] = textRange().getClientRects();
    const own = document.createRange();
    own.selectNodeContents(input);
    const [mine] = own.getClientRects();
    if (first && mine && typedText(input))
      shift = [
        first.left + frame.left - mine.left,
        first.top + frame.top - mine.top,
      ];
    host.style.translate = `${shift[0]}px ${shift[1]}px`;
  };

  const restore = () => {
    if (target.kind === 'text') target.node.data = savedText;
    else target.element.replaceChildren(...saved);
  };

  const read = () => {
    const text = typedText(input);

    return (isMultiline ? text : text.replace(/\s*\n\s*/g, ' ')).trim();
  };

  const untouched = read();

  const changed = () => {
    const text = read();

    return text === untouched ? undefined : text;
  };

  if (field) show(field.text);
  place();

  return { input, show, place, restore, isMultiline, changed };
}
