// @wc-ignore-file

/** What the text of a document can be made of. */
const TAGS = [
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'ul',
  'ol',
  'li',
  'li > p',
  'blockquote',
  'pre',
  'code',
  'a',
  'strong',
  'em',
  'table',
  'th',
  'td',
  'hr',
  'img',
];

const TEXT = [
  'color',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'font-stretch',
  'font-variant',
  'letter-spacing',
  'word-spacing',
  'line-height',
  'text-align',
  'text-transform',
  'text-wrap-style',
];
const BOX = [
  'margin-top',
  'margin-bottom',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'max-width',
  'background-color',
  'border-top',
  'border-right',
  'border-bottom',
  'border-left',
  'border-radius',
  'list-style-type',
  'text-decoration-line',
  'text-decoration-color',
  'text-decoration-thickness',
  'text-underline-offset',
];

/**
 * Styles for an editor in the app, that make a document look as it does in
 * `article`. They are the lengths, fonts and colours the browser computed for
 * the page, set one by one: none of the page's own CSS gets into the app.
 */
export function documentStyles(
  article: HTMLElement,
  scope: string,
): CSSStyleSheet {
  const view = article.ownerDocument.defaultView!;
  const sheet = new CSSStyleSheet();

  const copy = (from: Element, selector: string, names: string[]) => {
    const rule = sheet.cssRules[
      sheet.insertRule(`${selector} {}`, sheet.cssRules.length)
    ] as CSSStyleRule;
    const style = view.getComputedStyle(from);
    for (const name of names)
      rule.style.setProperty(name, style.getPropertyValue(name), 'important');
  };

  copy(article, `${scope} .tiptap`, TEXT);
  sheet.insertRule(
    `${scope} .tiptap { display: flow-root !important; width: 100% !important; caret-color: currentColor !important; }`,
  );

  for (const tag of TAGS) {
    // Between two others, as the first and the last often have no margin.
    const [filler, probe, end] = [tag, tag, tag].map(name =>
      build(article.ownerDocument, name),
    );
    article.append(filler, probe, end);
    let from: Element = probe;
    while (from.firstElementChild) from = from.firstElementChild;
    copy(from, `${scope} .tiptap ${tag}`, [...TEXT, ...BOX]);
    [filler, probe, end].forEach(element => element.remove());
  }

  // As the page has it, where the margins of the first and the last can be
  // those of the article itself.
  const box = article.getBoundingClientRect();
  const { firstElementChild: first, lastElementChild: last } = article;

  if (first && last) {
    const style = view.getComputedStyle(article);
    const inset = (side: 'Top' | 'Bottom') =>
      parseFloat(style[`padding${side}`]) +
      parseFloat(style[`border${side}Width`]);
    const above = first.getBoundingClientRect().top - box.top - inset('Top');
    const below =
      box.bottom - last.getBoundingClientRect().bottom - inset('Bottom');
    sheet.insertRule(
      `${scope} .tiptap > :first-child:first-child { margin-top: ${above}px !important; }`,
      sheet.cssRules.length,
    );
    sheet.insertRule(
      `${scope} .tiptap > :last-child:last-child { margin-bottom: ${below}px !important; }`,
      sheet.cssRules.length,
    );
  }

  return sheet;
}

/** `li > p` as elements. */
function build(doc: Document, tag: string): Element {
  const names = tag.split(' > ');
  const elements = names.map(name => doc.createElement(name));
  elements.forEach(
    (element, index) =>
      elements[index + 1] && element.append(elements[index + 1]),
  );

  return elements[0];
}
