// @wc-ignore-file
/**
 * How plain HTML looks in an app: buttons, fields, tables and cards in the
 * host's colours, so that an app without a style of its own looks finished, in
 * light and dark.
 *
 * It holds in two places only, as every app that was made before it has to stay
 * as it is:
 * - an element with the class `atomic-ui`, which `store.ui.list` has;
 * - an app without any `<style>`, but for the elements it styles itself.
 *
 * `:where()` gives all of it no weight, so whatever an app says itself wins.
 */

/** The first two are of the frame's own document (`appFrameDocument.ts`). */
const NO_STYLES =
  ':root:not(:has(body style, body link, head > style ~ style ~ style, head > link)) #root';

const rule = (selectors: string, css: string, state = '') =>
  `:where(${selectors
    // Not at the commas inside `:not()` and `:is()`.
    .split(/, (?![^(]*\))/)
    .flatMap(each => [
      `.atomic-ui ${each}`,
      `${NO_STYLES} ${each}:not([style])`,
    ])
    .join(', ')})${state && `:where(${state})`} { ${css} }`;

const FIELDS =
  'input:not([type="checkbox"], [type="radio"], [type="range"], [type="color"], [type="file"], [type="button"], [type="submit"], [type="reset"], [type="image"]), select, textarea';
const BUTTONS =
  'button:not(.atomic-button), input:is([type="button"], [type="submit"], [type="reset"])';
const BORDER = '1px solid var(--t-color-bg-2)';

export const APP_LOOK = [
  // Not around what fills the screen by itself, such as a canvas.
  `:where(#root.atomic-ui, ${NO_STYLES}:not(:has(> [style], > canvas, > svg, > iframe, > video))) { padding: var(--t-size-4); overflow: auto; }`,
  rule(
    'button, input:is([type="button"], [type="submit"], [type="reset"])',
    `font: inherit; line-height: 1.25; min-height: 2.25rem; padding: 0.4rem 0.9rem; border: ${BORDER}; border-radius: var(--t-radius); cursor: pointer;`,
  ),
  rule(BUTTONS, 'background: var(--t-color-bg); color: var(--t-color-text);'),
  rule(
    BUTTONS,
    'border-color: var(--t-color-main); color: var(--t-color-main);',
    ':hover:not(:disabled)',
  ),
  rule('.atomic-button', 'border-color: transparent; font-weight: 600;'),
  rule('button', 'opacity: 0.5; cursor: default;', ':disabled'),
  rule(
    `button, ${FIELDS}, summary`,
    'outline: 2px solid var(--t-color-main); outline-offset: 1px;',
    ':focus-visible',
  ),
  rule(
    FIELDS,
    `font: inherit; line-height: 1.25; min-height: 2.25rem; padding: 0.4rem 0.6rem; border: ${BORDER}; border-radius: var(--t-radius); background: var(--t-color-bg); color: var(--t-color-text); max-width: 100%;`,
  ),
  rule('textarea', 'min-height: 5rem; resize: vertical;'),
  rule(
    'input:is([type="checkbox"], [type="radio"], [type="range"]), progress',
    'accent-color: var(--t-color-main);',
  ),
  rule(
    'input:is([type="checkbox"], [type="radio"])',
    'width: 1.1rem; height: 1.1rem; vertical-align: -0.2em;',
  ),
  rule(
    'form',
    'display: grid; gap: var(--t-size-3); justify-items: start; margin-bottom: var(--t-size-4);',
  ),
  rule('table', 'border-collapse: collapse; max-width: 100%;'),
  rule(
    'th, td',
    `padding: 0.5rem 0.75rem; border-bottom: ${BORDER}; text-align: start;`,
  ),
  rule('th', 'color: var(--t-color-text-light); font-weight: 600;'),
  rule(
    'article',
    `padding: var(--t-size-4); margin-bottom: var(--t-size-3); border: ${BORDER}; border-radius: var(--t-radius); background: var(--t-color-bg);`,
  ),
  rule('small', 'color: var(--t-color-text-light);'),

  // The parts of `store.ui.list` (`viewClient.js`).
  ':where(.atomic-list) { display: block; margin-bottom: var(--t-size-5); }',
  ':where(.atomic-list > header) { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--t-size-3); margin-bottom: var(--t-size-3); }',
  ':where(.atomic-list) > header > h2 { margin: 0; }',
  `:where(.atomic-list > ul) { list-style: none; margin: 0; padding: 0; border: ${BORDER}; border-radius: var(--t-radius); background: var(--t-color-bg); }`,
  ':where(.atomic-list > ul:empty) { display: none; }',
  ':where(.atomic-list > ul > li) { display: flex; align-items: center; gap: var(--t-size-2); padding: var(--t-size-3) var(--t-size-4); }',
  `:where(.atomic-list > ul > li + li) { border-top: ${BORDER}; }`,
  ':where(.atomic-list-row) { flex: 1; min-width: 0; overflow-wrap: anywhere; }',
  ':where(.atomic-list-values) { display: flex; flex-wrap: wrap; gap: 0 var(--t-size-4); color: var(--t-color-text-light); font-size: 0.9rem; }',
  ':where(.atomic-list-values) dt, :where(.atomic-list-values) dd { display: inline; margin: 0; }',
  ':where(.atomic-list > p) { margin: 0; color: var(--t-color-text-light); }',
  ':where(.atomic-list .atomic-list-icon) { display: grid; place-items: center; flex-shrink: 0; width: 2.5rem; min-height: 2.5rem; padding: 0; border-color: transparent; background: transparent; color: var(--t-color-text-light); }',
  ':where(.atomic-list .atomic-list-icon:hover) { background: var(--t-color-bg-1); color: var(--t-color-text); }',
].join('\n');
