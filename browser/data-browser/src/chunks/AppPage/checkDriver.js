// @wc-ignore-file
/**
 * Uses an app once it is open: says what it shows, then presses its buttons.
 * Or takes the steps it is given one by one (`try_app`), as a person would.
 *
 * Runs inside the frame of a check and nowhere else, as nothing outside a
 * null-origin frame can reach its buttons. It is added to the store client
 * (`checkClient` in `appCheck.ts`), hears the host as that does, and leaves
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
const FIELDS =
  'input:not([type="hidden"], [type="button"], [type="submit"], [type="reset"], [type="image"]), textarea, select, [contenteditable=""], [contenteditable="true"]';
/** Labels named when there is none like the one asked for. */
const MOST_LABELS = 25;
/** How long a step waits for what it needs to appear. */
const APPEAR_MS = 1500;
/** A step can skip an hour. */
const MOST_WAIT_S = 3600;
/** The keys with a name, and the number old code knows them by. */
const KEYS = {
  Enter: 13,
  Escape: 27,
  Tab: 9,
  Backspace: 8,
  Delete: 46,
  ' ': 32,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
};

export function driveCheck({
  listen,
  post,
  isWaiting,
  clock,
  onStaged,
  nameOf = property => property,
}) {
  // Never shown to the person. The frame of a check may not open them either.
  window.alert = text => post({ type: '__atomic_check_told', text });
  window.confirm = () => true;

  window.prompt = question => {
    post({ type: '__atomic_check_dismissed', what: `prompt("${question}")` });

    return null;
  };

  window.open = () => null;

  // The browser shows this next to the field, and puts the focus there, which
  // belongs to the person.
  HTMLFormElement.prototype.reportValidity = function () {
    const wrong = this.querySelector(':invalid:not(fieldset)');

    if (wrong) {
      const field = fields().find(({ element }) => element === wrong);
      post({
        type: '__atomic_check_told',
        text: `${field?.label ?? 'a field'}: ${wrong.validationMessage}`,
      });
    }

    return this.checkValidity();
  };

  // The browser takes its time for this in a frame that is out of sight, and
  // nothing here would know that the app is still waiting for it.
  if (globalThis.HTMLCanvasElement?.prototype.toBlob)
    HTMLCanvasElement.prototype.toBlob = function (hear, ...as) {
      const [head, data] = this.toDataURL(...as).split(',');
      const bytes = Uint8Array.from(atob(data ?? ''), each =>
        each.charCodeAt(0),
      );
      const type = /^data:([^;]+)/.exec(head)?.[1];
      const blob = bytes.length > 0 ? new Blob([bytes], { type }) : null;
      void Promise.resolve().then(() => hear(blob));
    };

  let presses = 0;
  /** The values that were set on a resource, and at which press. */
  const staged = new Map();

  onStaged?.((changed, property, title) =>
    staged.set(`"${nameOf(property)}" of "${clean(title)}"`, {
      changed,
      property,
      at: presses,
    }),
  );

  /** Those that were not saved. `past`: something was pressed since, so it is
   *  no longer the work of the last press. */
  const unsaved = () =>
    [...staged].flatMap(([what, { changed, property, at }]) =>
      changed.has(property) ? [{ what, past: at < presses }] : [],
    );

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
    reportDead();
    lookAtClasses();
    id ??= idIn(document.body.innerText);
  };

  /** The first id that was shown to the person, if any. */
  let id;

  /** The best each button got, by label: hidden, disabled or usable. */
  const states = new Map();

  function noteStates() {
    for (const element of document.querySelectorAll(BUTTONS)) {
      // What is hidden has no innerText in every case.
      const label =
        clean(namesOfButton(element).find(Boolean)) ||
        clean(element.textContent);
      const state = isUsable(element) ? 2 : isShown(element) ? 1 : 0;
      if (label) states.set(label, Math.max(state, states.get(label) ?? 0));
    }
  }

  /** What the page shell would never report: the browser refuses such a handler
   *  without an error. Each is named once. */
  const dead = new Set();

  function reportDead() {
    for (const element of document.body.querySelectorAll('*'))
      for (const { name, value } of element.attributes) {
        if (name.toLowerCase() === 'classname') misnamed = true;
        if (!/^on[a-z]+$/.test(name) || dead.has(name + value)) continue;
        dead.add(name + value);
        post({
          type: '__atomic_plugin_error',
          message: `${name}="${clean(value)}" in HTML never runs: an app has no inline handlers. Use element.${name} = fn or element.addEventListener("${name.slice(2)}", fn), for every on… attribute`,
        });
      }
  }

  /** Whether an element has an attribute `className`, which does nothing. */
  let misnamed = false;
  /** The selectors in the styles of the app. Of each with a class, those
   *  classes that no element had while there was one for the rest of the selector. */
  const rules = new Map();
  const selectors = new Set();
  /** Of the classes in them: whether an element had it at any time. */
  const classes = new Map();

  function lookAtClasses() {
    // The theme is ours: `appFrameDocument.ts`.
    for (const { sheet } of document.querySelectorAll(
      'style:not(#__atomic_theme)',
    ))
      for (const selector of selectorsIn(sheet)) {
        selectors.add(selector);
        if (classesOf(selector).length > 0 && !rules.has(selector))
          rules.set(selector, new Set());
      }

    for (const [selector, without] of rules)
      for (const name of classesOf(selector)) {
        const isThere =
          classes.get(name) || document.getElementsByClassName(name).length > 0;
        classes.set(name, isThere);
        if (
          !isThere &&
          !selectors.has(plainOf(selector, name)) &&
          isOfSomething(withoutClass(selector, name))
        )
          without.add(name);
      }
  }

  /**
   * Why the app looks bare, if its styles for a class did nothing: as `message`,
   * and whether that is so for all of them, which is `certain` when what they
   * are for was there.
   */
  function styleMistake() {
    if (misnamed)
      return {
        message:
          'An element has an attribute "className", which gives it no class, so its styles do nothing. Use element.className = "…" or setAttribute("class", "…"), also in a helper that sets attributes.',
      };
    // One class around everything that no element has.
    const all = [...rules];
    const missing = [...classes]
      .filter(([, isThere]) => !isThere)
      .map(([name]) => ({
        name,
        hang: all.filter(([selector]) => classesOf(selector).includes(name))
          .length,
        would: all.filter(([, without]) => without.has(name)).length,
      }))
      .filter(({ hang, would }) => would >= FEW_RULES && hang > all.length / 2)
      .sort((a, b) => b.hang - a.hang)[0];

    if (missing)
      return {
        message: `${missing.hang} of the ${all.length} style rules with a class need ".${missing.name}" around what they style, and no element has that class, so they do nothing. Give it to the element around it all, as in root.className = 'atomic-ui ${missing.name}', or take it out of the rules.`,
        certain: missing.hang === all.length,
      };

    if ([...classes.values()].some(Boolean) || classes.size === 0)
      return undefined;

    return {
      message: `The <style> of the app has ${listed(
        'the classes',
        [...classes.keys()].map(name => `.${name}`),
      )}, but no element had any of them, so the app may look bare. Are the classes set, with element.className = "…"?`,
    };
  }

  /** Variables of the theme that it does not have: such a colour is none. */
  function themeMistake() {
    const theme = document.getElementById('__atomic_theme')?.textContent ?? '';
    if (!theme.includes('--t-')) return undefined;

    const own = [
      ...document.querySelectorAll('style:not(#__atomic_theme), [style]'),
    ]
      .map(each => each.getAttribute('style') ?? each.textContent)
      .join('\n');
    const unknown = new Set(
      // One with a second value after a comma has something to fall back on.
      [...own.matchAll(/var\(\s*(--t-[\w-]+)\s*\)/g)]
        .map(([, name]) => name)
        .filter(name => !`${theme}${own}`.includes(`${name}:`)),
    );
    if (unknown.size === 0) return undefined;
    const colors = [...new Set(theme.match(/--t-color-[\w-]+(?=:)/g))];

    return {
      message: `The theme has no ${[...unknown].slice(0, 8).join(', ')}, so what uses that has no colour or size. ${listed('Its colours:', colors)}`,
    };
  }

  /**
   * A canvas of which most is cut off and cannot be scrolled to, as the column
   * around it is not as high as what is in it: a drawing board in a window that
   * is not high. Only when that is why: it says so if the canvas is there once
   * its box does not shrink. A view on a larger world is not.
   */
  let cutOff;

  function lookAtCanvases() {
    if (cutOff) return;

    for (const canvas of document.querySelectorAll('canvas')) {
      const { height } = canvas.getBoundingClientRect();
      if (height < 100 || !isShown(canvas)) continue;

      for (
        let box = canvas.parentElement;
        box && box !== document.body;
        box = box.parentElement
      ) {
        const { overflowY } = getComputedStyle(box);
        if (/auto|scroll/.test(overflowY)) break;
        const before = box.clientHeight;
        if (!/hidden|clip/.test(overflowY) || before > height / 2) continue;
        const own = box.getAttribute('style');
        box.style.setProperty('flex-shrink', '0', 'important');
        const after = box.clientHeight;
        if (own === null) box.removeAttribute('style');
        else box.setAttribute('style', own);
        if (after < height * 0.9) continue;
        const name = box.classList[0]
          ? `.${box.classList[0]}`
          : `<${box.tagName.toLowerCase()}>`;
        cutOff = {
          message: `Of the canvas, ${Math.round(height)} px high, only ${before} px can be seen in a window of ${window.innerHeight} px: the flex column it is in is lower than what is in it, and shrinks "${name}" (overflow: hidden) around the canvas. Give "${name}" \`flex-shrink: 0\`, or let the column be as high as its content (min-height instead of height).`,
          certain: true,
        };

        return;
      }
    }
  }

  const inState = wanted =>
    [...states].flatMap(([label, state]) => (state === wanted ? [label] : []));

  const pressed = new WeakSet();
  const names = new Set();
  /** Presses per look, so the squares of a board do not come first and last. */
  const kinds = new Map();

  /** The buttons that were not pressed yet, by a name that survives when an
   *  app draws itself again: the label, and which one of that label it is. */
  function left() {
    const seen = new Map();

    return [...within().querySelectorAll(BUTTONS)]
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
    noteStates();
    lookAtCanvases();
    post({
      type: '__atomic_check_shows',
      text: document.body.innerText,
      children: document.getElementById('root')?.childElementCount,
    });
    const until = performance.now() + MAX_MS;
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
      noteStates();
      lookAtCanvases();
    }

    post({
      type: '__atomic_check_done',
      left: left().length,
      hidden: inState(0),
      disabled: inState(1),
      style: cutOff ?? styleMistake() ?? themeMistake(),
      id,
      unsaved: unsaved(),
    });
  }

  const { port1, port2 } = new MessageChannel();

  /** Lets the app finish what a timer started. */
  const rest = async () => {
    await new Promise(resolve => {
      port1.onmessage = resolve;
      port2.postMessage(0);
    });
    if (isWaiting()) await settle();
  };

  const wait = async seconds => {
    const asked = Math.min(seconds, MOST_WAIT_S);
    const passed = await clock.skip(asked * 1000, rest);
    if (passed < seconds * 1000)
      return `only ${Math.round(passed / 1000)} seconds, more is not possible in one step`;
  };

  const takeStep = stepTaker(settle, wait);

  const step = async given => {
    if ([given.press, given.select, given.key].some(each => each !== undefined))
      presses++;

    return { ...(await takeStep(given)), ...look(), id, unsaved: unsaved() };
  };

  listen(message => {
    if (message?.type === '__atomic_check_use') void use();
    if (message?.type === '__atomic_check_step')
      void step(message.step).then(went =>
        post({ type: '__atomic_check_stepped', ...went }),
      );
    if (message?.type === '__atomic_check_waited') waited();
  });
}

/** The rule that `.night .card` is a variant of: another look for what `.card`
 *  styles already, which may wait for its class. */
const plainOf = (selector, name) =>
  selector.replaceAll(`.${name}`, '').replace(/\s+/g, ' ').trim();

/** Below this, rules that style nothing say nothing: a state that never came. */
const FEW_RULES = 5;

/** One for each part between commas, also of the rules inside `@media` and
 *  inside another rule. */
function selectorsIn(rules, around) {
  return [...(rules?.cssRules ?? [])].flatMap(rule => {
    const own = partsOf(rule.selectorText ?? '').map(part =>
      around === undefined
        ? part
        : part.includes('&')
          ? part.replaceAll('&', `:is(${around})`)
          : `${around} ${part}`,
    );

    return [
      ...own,
      ...(own.length > 0
        ? own.flatMap(part => selectorsIn(rule, part))
        : selectorsIn(rule, around)),
    ];
  });
}

/** Without a comma in `:is(a, b)`. */
const partsOf = selector =>
  selector
    .split(/,(?![^(]*\))/)
    .map(part => part.trim())
    .filter(Boolean);

const CLASS = /\.(-?[a-z_][\w-]*)/gi;
const classesOf = selector => [
  ...new Set([...selector.matchAll(CLASS)].map(([, name]) => name)),
];

/** The same, where an element does not need the class. */
const withoutClass = (selector, name) =>
  selector.replaceAll(CLASS, (all, found) =>
    found === name ? ':not(atomic-none)' : all,
  );

/** Whether an element has this style, also if only while it is pointed at. */
function isOfSomething(selector) {
  const lasting = selector
    .replace(
      /::?(before|after|placeholder|marker|backdrop|selection|[a-z]*-[a-z-]+(\([^)]*\))?)/gi,
      '',
    )
    .replace(
      /:(hover|active|focus|visited|target|checked|disabled|enabled|invalid|valid|empty|open)\b/gi,
      '',
    )
    .trim();

  try {
    return document.querySelector(lasting || '*') !== null;
  } catch {
    // Not one this can read, so nothing is wrong with it.
    return true;
  }
}

/** An id where a person expects a name. A style can show it in capitals. */
const idIn = text => /\b(atomic|did|internal):[\w:/.-]{8,}/i.exec(text)?.[0];

function isUsable(element) {
  return (
    !element.matches(':disabled, [aria-disabled="true"]') && isShown(element)
  );
}

const LABEL_CHARS = 40;
const clean = text =>
  String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, LABEL_CHARS);

function labelOf(element) {
  return clean(namesOfButton(element).find(Boolean)) || 'without a label';
}

const namesOfButton = element => [
  element.getAttribute('aria-label'),
  element.innerText,
  element.value,
  element.title,
  // In English, of a part of the platform.
  element.dataset.label,
];

/** Where a person can press and type: in the form of the host, once open. */
const within = () =>
  document.querySelector('[data-check-form]') ?? document.body;

/** What the app shows now. What is drawn on a canvas cannot be read. */
function look() {
  const all = selector =>
    [...document.querySelectorAll(selector)].filter(isShown);

  return {
    text: document.body.innerText,
    inFields: all(FIELDS)
      .filter(({ type }) => !/^(password|checkbox|radio)$/.test(type))
      .map(element => element.value)
      .filter(Boolean)
      .join('\n'),
    inLabels: all('[aria-label], [alt], [title]')
      .flatMap(element =>
        ['aria-label', 'alt', 'title'].map(name => element.getAttribute(name)),
      )
      .filter(Boolean)
      .join('\n'),
    canvas: all('canvas').length > 0,
  };
}

/** A step that cannot be done. `unsure`: maybe only not by this check. */
class Cannot extends Error {
  constructor(message, unsure = false) {
    super(message);
    this.unsure = unsure;
  }
}

/** What the step needs is not there, or not yet: nothing was done. */
class Missing extends Cannot {}

/**
 * Does one step the way a person would, as far as events made by code go. Says
 * `problem` when it cannot be done, and `note` when there is something to add.
 * What the app itself throws goes to the window, not to here.
 */
function stepTaker(settle, wait) {
  /** The field that was typed into last: where a key goes. */
  let field;
  /** Who gets the moves of the pointer. A browser refuses to capture one that
   *  does not exist, which would look like a mistake in the app. */
  let captured;

  Element.prototype.setPointerCapture = function () {
    captured = this;
  };

  Element.prototype.releasePointerCapture = () => {
    captured = undefined;
  };

  Element.prototype.hasPointerCapture = function () {
    return captured === this;
  };

  // A frame that is kept away from the person has nothing under the pointer.
  document.elementFromPoint = elementAt;

  function pointer(element, type, { x, y }, over = {}) {
    const Kind =
      (/^(pointer|click)/.test(type) && globalThis.PointerEvent) || MouseEvent;

    return element.dispatchEvent(
      new Kind(type, {
        bubbles: true,
        cancelable: true,
        composed: true,
        clientX: x,
        clientY: y,
        screenX: x,
        screenY: y,
        detail: type === 'click' ? 1 : 0,
        pointerId: 1,
        isPrimary: true,
        pointerType: 'mouse',
        pressure: type === 'pointerup' ? 0 : 0.5,
        buttons: /up$|click/.test(type) ? 0 : 1,
        ...over,
      }),
    );
  }

  function leaveField() {
    if (field?.element.isConnected) focusEvents(field.element, 'blur');
    field = undefined;
  }

  function press(label) {
    const { element, note } = findPressable(label);
    if (field?.element !== element) leaveField();
    const at = middleOf(element);
    pointer(element, 'pointerdown', at);
    pointer(element, 'mousedown', at);
    pointer(element, 'pointerup', at);
    pointer(element, 'mouseup', at);
    // As in a browser: what went away meanwhile is not clicked.
    if (element.isConnected) pointer(element, 'click', at);
    else return 'it went away before the click: redraw on click, not earlier';
    if (element.hasAttribute('onclick') && !element.onclick)
      return 'but its onclick="…" in the HTML never runs';
    if (element.matches(FIELDS)) field = { element, name: clean(label) };

    return note;
  }

  async function typeInto(text, into) {
    const { element: found, name, note } = findField(into);
    let element = found;
    if (element.matches(':disabled') || element.readOnly)
      throw new Missing(`the field "${name}" is there, but it is disabled`);
    if (field?.element !== element) leaveField();
    field = { element, name };
    focusEvents(element, 'focus');

    if (element.type === 'checkbox' || element.type === 'radio') {
      const on = !/^(false|nee|no|uit|off|0|)$/i.test(text.trim());
      if (element.checked !== on) element.click();

      return note;
    }

    if (element.type === 'file')
      throw new Cannot('this check has no files to choose', true);

    const redrawn = await typeFirst(element, text);

    // Drawn again. A good app puts the cursor back in the new one.
    if (!element.isConnected) {
      const cursor = document.activeElement;
      const again = cursor?.matches(FIELDS)
        ? { element: cursor }
        : pick(into ?? name, fields());
      if (!again) return [note, redrawn].filter(Boolean).join('; ');
      element = again.element;
      field = { element, name };
      focusEvents(element, 'focus');
    }

    if (element.tagName === 'SELECT') choose(element, text);
    else if (element.isContentEditable) element.textContent = text;
    else {
      element.value =
        element.maxLength > 0 ? text.slice(0, element.maxLength) : text;
      if (text && !element.value)
        throw new Cannot(
          `the field "${name}" is of type ${element.type} and does not take "${text}"${/date|time|month|week/.test(element.type) ? '. A date is written as 2026-12-31, a time as 18:30, both as 2026-12-31 18:30' : ''}`,
        );
    }

    typed(element, text);
    element.dispatchEvent(new Event('change', { bubbles: true }));

    return [note, redrawn].filter(Boolean).join('; ') || undefined;
  }

  function typed(element, text) {
    element.dispatchEvent(
      new InputEvent('input', {
        bubbles: true,
        data: text,
        inputType: 'insertText',
      }),
    );
    element.dispatchEvent(keyEvent('keyup', text.slice(-1)));
  }

  /** The first character by itself, as a person types it. Says so when the
   *  field does not outlive that. The rest goes in at once. */
  async function typeFirst(element, text) {
    const takesKeys =
      element.tagName === 'TEXTAREA' ||
      /^(text|search|number|tel|url|email|password)$/.test(element.type);
    if (!takesKeys || text.length < 2) return undefined;
    const before = element.value;
    element.value = text[0];

    // No number yet, such as the minus of -5.
    if (!element.value) {
      element.value = before;

      return undefined;
    }

    typed(element, text[0]);
    await settle();
    if (element.isConnected || document.activeElement?.matches(FIELDS))
      return undefined;

    return 'the app takes this field away at the first character, so a person can type ONE character and then has to click it again. Draw again on `change`, or only what is around the field';
  }

  /** An option, in the only list that has it. A list can be made of buttons. */
  function selectOption(text) {
    const having = fields().filter(
      ({ element }) => element.tagName === 'SELECT' && optionOf(element, text),
    );
    if (having.length === 0) return press(text);
    if (having.length > 1)
      throw new Cannot(
        `more than one list has the option "${text}": say with \`into\` which. ${listed(
          'They are',
          having.map(each => each.label),
        )}`,
      );

    return typeInto(text, having[0].label);
  }

  function pressKey(name) {
    const key = /^(space|spatie)$/i.test(name)
      ? ' '
      : (Object.keys(KEYS).find(k => k.toLowerCase() === name.toLowerCase()) ??
        name);
    if (key.length > 1 && !(key in KEYS))
      throw new Cannot(
        `this check does not know the key "${name}". It knows single characters, Space and ${Object.keys(
          KEYS,
        )
          .filter(k => k.trim())
          .join(', ')}`,
        true,
      );

    // The app may have drawn the field again since.
    if (field && !field.element.isConnected)
      field.element = fields().find(({ names }) =>
        names.includes(field.name),
      )?.element;
    const target = field?.element ?? document.activeElement ?? document.body;
    const goesOn = target.dispatchEvent(keyEvent('keydown', key));

    if (goesOn && key === 'Enter' && target.tagName === 'INPUT')
      target.form
        ?.querySelector('button:not([type="button"]), input[type="submit"]')
        ?.click();
    if (target.isConnected) target.dispatchEvent(keyEvent('keyup', key));
  }

  async function drag(label, to) {
    const { element, note } = findPressable(label);
    const canvas = element.tagName === 'CANVAS';
    if (to === undefined && !canvas)
      throw new Cannot(`say with \`to\` where "${label}" has to go`);
    leaveField();
    const target = to === undefined ? element : findPressable(to).element;
    // On a canvas: a stroke across it.
    const from = middleOf(element, canvas && target === element ? 0.25 : 0.5);
    const end = middleOf(target, canvas && target === element ? 0.75 : 0.5);

    pointer(element, 'pointerdown', from);
    pointer(element, 'mousedown', from);
    const carried = element.closest('[draggable="true"]');
    if (carried) return (await carry(carried, target, from, end)) ?? note;
    await settle();

    for (let part = 0; part <= 1; part += 0.25) {
      const at = {
        x: from.x + (end.x - from.x) * part,
        y: from.y + (end.y - from.y) * part,
      };
      const under = captured ?? elementAt(at.x, at.y) ?? target;
      pointer(under, 'pointermove', at);
      pointer(under, 'mousemove', at);
    }

    const last = target.isConnected
      ? target
      : (elementAt(end.x, end.y) ?? document.body);
    pointer(captured ?? last, 'pointerup', end);
    pointer(last, 'mouseup', end);
    captured = undefined;
    if (target === element) pointer(last, 'click', end);

    return note;
  }

  /** The drag and drop of the browser, which sends other events. */
  async function carry(source, target, from, end) {
    const dataTransfer = new DataTransfer();

    const send = (element, type, at) => {
      const event = new DragEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX: at.x,
        clientY: at.y,
        dataTransfer,
      });
      element.dispatchEvent(event);

      return event.defaultPrevented;
    };

    if (send(source, 'dragstart', from)) return 'the app stopped the drag';
    await settle();
    send(target, 'dragenter', end);
    const accepted = send(target, 'dragover', end);
    if (accepted) send(target, 'drop', end);
    if (source.isConnected) send(source, 'dragend', end);
    if (!accepted)
      throw new Cannot(
        'it cannot be dropped there: nothing calls preventDefault() on `dragover`',
      );
  }

  return async function take(step, until = performance.now() + APPEAR_MS) {
    let went = {};

    try {
      const note =
        step.press !== undefined
          ? press(step.press)
          : step.select !== undefined
            ? await selectOption(step.select)
            : step.type !== undefined
              ? await typeInto(step.type, step.into)
              : step.key !== undefined
                ? pressKey(step.key)
                : step.drag !== undefined
                  ? await drag(step.drag, step.to)
                  : step.wait !== undefined
                    ? await wait(step.wait)
                    : undefined;
      went = { note };
    } catch (e) {
      if (e instanceof Missing && performance.now() < until) {
        await settle();

        return take(step, until);
      }

      // Anything else than `Cannot` is a mistake of this check.
      went = {
        problem: e.message,
        unsure: e.unsure ?? true,
        missing: e instanceof Missing,
      };
    }

    await settle();

    return went;
  };
}

const optionOf = (select, text) =>
  [...select.options].find(option =>
    [option.text, option.value].some(
      each => clean(each).toLowerCase() === clean(text).toLowerCase(),
    ),
  );

function choose(select, text) {
  const options = [...select.options];
  const option = optionOf(select, text);
  const names = options.map(each => clean(each.text)).filter(Boolean);
  if (!option)
    throw new Cannot(
      names.length > 0
        ? `there is no option "${text}" in that list. ${listed('It has', names)}`
        : `there is no option "${text}" in that list: it has nothing to choose from. Should it have the rows of a table? Then look whether those rows are there by now, whether the app reads them from that table, and whether it draws the list again after one was added`,
    );
  if (select.multiple) option.selected = true;
  else select.value = option.value;
}

/** Only the events: the real focus belongs to the person, who may be typing. */
function focusEvents(element, type) {
  element.dispatchEvent(new FocusEvent(type));
  element.dispatchEvent(
    new FocusEvent(type === 'focus' ? 'focusin' : 'focusout', {
      bubbles: true,
    }),
  );
}

function keyEvent(type, key) {
  const code = /^[a-z]$/i.test(key)
    ? `Key${key.toUpperCase()}`
    : /^\d$/.test(key)
      ? `Digit${key}`
      : key === ' '
        ? 'Space'
        : key;

  return new KeyboardEvent(type, {
    key,
    code,
    keyCode: KEYS[key] ?? key.toUpperCase().charCodeAt(0),
    bubbles: true,
    cancelable: true,
  });
}

function middleOf(element, part = 0.5) {
  const { left, top, width, height } = element.getBoundingClientRect();

  return { x: left + width * part, y: top + height * part };
}

/** The topmost element at a point, near enough: the last one drawn there. */
function elementAt(x, y) {
  return (
    [...document.body.querySelectorAll('*')]
      .filter(element => {
        const { left, right, top, bottom } = element.getBoundingClientRect();

        return (
          x >= left &&
          x <= right &&
          y >= top &&
          y <= bottom &&
          isShown(element) &&
          getComputedStyle(element).pointerEvents !== 'none'
        );
      })
      .at(-1) ?? null
  );
}

function isShown(element) {
  return (
    element.getClientRects().length > 0 &&
    getComputedStyle(element).visibility !== 'hidden'
  );
}

/**
 * What is meant by a label: the same text, else in other letters, else the only
 * one that has it in it. "label (2)" is the second one, unless that is a label.
 */
function pick(wanted, named) {
  const whole = clean(wanted);
  const [, text = whole, nth = '1'] = /^(.+) \((\d+)\)$/.exec(whole) ?? [];
  const low = each => clean(each).toLowerCase();
  const having = test => named.filter(({ names }) => names.some(test));

  for (const [label, n] of [
    [whole, 1],
    [text, Number(nth)],
  ])
    for (const found of [
      having(name => clean(name) === label),
      having(name => low(name) === low(label)),
    ])
      if (found.length >= n)
        return {
          ...found[n - 1],
          note:
            found.length > 1 && nth === '1'
              ? `the first of ${found.length} with this label; "${label} (2)" is the second`
              : undefined,
        };

  const partly = having(name => low(name).includes(low(whole)));
  if (whole.length > 2 && partly.length === 1 && !deletesInstead(partly[0]))
    return { ...partly[0], note: `it is called "${partly[0].label}"` };

  /** "Delete Bram" is not what is meant by "Bram". */
  function deletesInstead({ label }) {
    return DELETES.test(label) && !DELETES.test(whole);
  }
}

const DELETES =
  /delete|remove|verwijder|wissen|löschen|entfernen|eliminar|borrar|supprimer|effacer|hapus|^×|×$|[✕✖🗑]/iu;

/** A button, or else anything that is called or says exactly that. */
function findPressable(label) {
  // The drawing itself, and no button that has the word in it.
  const canvas = pick(
    label,
    [...within().querySelectorAll('canvas')]
      .filter(isShown)
      .map(element => ({ element, names: ['canvas'], label: 'canvas' })),
  );
  if (canvas) return canvas;

  const buttons = [...within().querySelectorAll(BUTTONS)]
    .filter(isShown)
    .map(element => ({
      element,
      names: namesOfButton(element),
      label: labelOf(element),
    }));
  const usable = buttons.filter(({ element }) => isUsable(element));
  const button = pick(label, usable);
  if (button) return button;

  if (pick(label, buttons))
    throw new Missing(`"${label}" is there, but it is disabled`);

  const others = [...within().querySelectorAll('*')]
    .filter(isShown)
    .map(element => ({
      element,
      names: [
        element.getAttribute('aria-label'),
        element.getAttribute('title'),
        element.getAttribute('alt'),
        element.placeholder,
        element.innerText,
        element.tagName === 'CANVAS' ? 'canvas' : undefined,
      ].filter(name => clean(name)),
    }))
    .filter(({ names }) => names.some(isLike))
    .filter(
      ({ element }, _, all) =>
        !all.some(
          other => other.element !== element && element.contains(other.element),
        ),
    );

  // Exactly that: a text with the word in it is no button.
  function isLike(name) {
    const bare = each =>
      clean(each)
        .replace(/ \(\d+\)$/, '')
        .toLowerCase();

    return bare(name) === bare(label);
  }

  const other = pick(label, others);
  if (other) return other;

  const drawn = look().canvas;
  throw new Missing(
    `there is nothing called "${label}". ${listed(
      'What can be pressed:',
      usable.map(each => each.label),
    )}${drawn ? '. The app also draws on a canvas, where this check finds nothing: `drag: "canvas"` makes a stroke on it' : ''}`,
    drawn,
  );
}

function fields() {
  return [...within().querySelectorAll(FIELDS)]
    .filter(isShown)
    .map(element => {
      const names = [
        element.getAttribute('aria-label'),
        ...[...(element.labels ?? [])].map(textWithoutFields),
        element.placeholder,
        element.name,
        element.id,
        element.title,
        // A text in front of it that was meant as a label.
        element.previousElementSibling?.matches(`${FIELDS}, ${BUTTONS}`)
          ? undefined
          : element.previousElementSibling?.textContent,
      ]
        .map(name => clean(name))
        .filter(Boolean);

      return { element, names, label: names[0] ?? 'without a label' };
    })
    .map(each =>
      each.names.length ? each : { ...each, names: ['without a label'] },
    );
}

function findField(into) {
  const all = fields();
  const [only] = all;
  if (into === undefined && all.length === 1)
    return { ...only, name: only.label };
  const found = into === undefined ? undefined : pick(into, all);
  if (found) return { ...found, name: found.names[0] };

  throw new Missing(
    `${into === undefined ? 'say with `into` which field' : `there is no field "${into}"`}. ${listed(
      'The fields:',
      all.map(each => each.label),
    )}${into === undefined ? '' : `. ${notOpenYet()}`}`,
  );
}

/** A model types into a form before it opens it. */
function notOpenYet() {
  const buttons = [...within().querySelectorAll(BUTTONS)]
    .filter(each => isShown(each) && isUsable(each))
    .map(labelOf);

  return `Does a button open the form it is in? Press that first. ${listed('The buttons:', buttons)}`;
}

function textWithoutFields(label) {
  const copy = label.cloneNode(true);
  copy.querySelectorAll(FIELDS).forEach(each => each.remove());

  return copy.textContent;
}

function listed(intro, labels) {
  const counts = new Map();
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  const all = [...counts].map(
    ([label, count]) => `"${label}"${count > 1 ? ` (${count}x)` : ''}`,
  );
  if (all.length === 0) return `${intro} nothing`;
  const more = all.length - MOST_LABELS;

  return `${intro} ${all.slice(0, MOST_LABELS).join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}
