// The page an app is opened in by a check (`input.check`): a small stand-in
// for the DOM and the rest of the browser, and the verdict.
//
// This is not a browser. What it has behaves as a browser's does, as far as
// opening an app needs it. What it lacks is not a fault of the app: every
// name a real browser knows (`browser-names.txt`) and this page does not have
// answers `undefined` and is remembered, and an error after such a miss is
// reported as "could not tell". Only an error that needed nothing missing is
// "broken".
//
// Evaluated after `prelude.js` and `web.js`, as a script named `check`; the
// app's module is named `plugin` and the store client `store`. The stack of
// an error says which of them threw it.
globalThis.__check = (function () {
  const g = globalThis;
  const spec = __atomic.check;
  const ROOT_ID = 'root';
  /** Who follows a try (`try.js`), when somebody uses the app here. */
  const desk = g.__desk;
  // The app gets no hold of it, nor of what it says: that goes as JSON.
  delete g.__desk;
  const { parse, stringify } = JSON;

  // ---- What this page lacks ----

  const missed = new Set();
  function miss(what) {
    if (missed.size < 12) missed.add(what);
    return undefined;
  }

  const members = new Set();
  const windowNames = [];
  const builtIns = [];
  for (const line of g.__browserNames.split('\n')) {
    const space = line.indexOf(' ');
    const name = line.slice(space + 1);
    if (line.startsWith('member ')) members.add(name);
    else if (line.startsWith('window ')) windowNames.push(name);
    else if (line.startsWith('js ')) builtIns.push(name);
  }
  delete g.__browserNames;

  /** Errors this page throws because a browser throws them too. */
  const asInBrowser = new WeakSet();
  function refuse(error) {
    asInBrowser.add(error);
    return error;
  }
  const domError = (message, name) => refuse(new DOMException(message, name));

  /**
   * Whether the app itself asks how something is laid out. The driver of a try
   * does so all the time, which says nothing about the app.
   */
  function byApp(name) {
    if (!desk) return true;
    if (!source.includes(name)) return false;
    const caller = new Error().stack
      .split('\n')
      .find(line => line.trim() && !/\bcheck:\d|\(native\)/.test(line));
    return !/\bstore:\d/.test(caller ?? '');
  }

  /** `target`, reporting a read of a member it lacks and a browser has. */
  function watched(target, label) {
    return new Proxy(target, {
      get(object, key, receiver) {
        // A field goes before anything else a form has: `form.name.value`.
        if (object.localName === 'form' && typeof key === 'string' && key[0] !== '_') {
          const named = object._field(key);
          if (named) return named;
        }
        if (typeof key === 'symbol' || key in object)
          return Reflect.get(object, key, receiver);
        // An event handler nobody set.
        if (/^on[a-z]+$/.test(key)) return null;
        if (members.has(key)) return miss(`${label(object)}.${key}`);
        return undefined;
      },
    });
  }

  // ---- Events ----

  const isCapture = options => (typeof options === 'object' ? !!options?.capture : !!options);

  /** What a listener throws does not stop the others. Who follows a try hears
   *  of it; a check stops there. */
  function guarded(run) {
    if (!desk) return run();
    try {
      return run();
    } catch (error) {
      uncaught(error);
    }
  }
  const uncaught = error => desk.threw(stringify(judge(error, 'view')), String(error?.message ?? error));

  class EventTarget {
    addEventListener(type, listener, options) {
      if (!listener) return;
      // What waits for one of these waits forever here.
      if (desk && (/^(transition|animation|hashchange|popstate)/.test(type) || (this instanceof Element && type === 'load')))
        miss(`the event ${type}`);
      this._listeners ??= [];
      const capture = isCapture(options);
      const same = entry =>
        entry.type === String(type) && entry.listener === listener && entry.capture === capture;
      if (!this._listeners.some(same))
        this._listeners.push({ type: String(type), listener, capture, once: !!options?.once });
    }
    removeEventListener(type, listener, options) {
      this._listeners = (this._listeners ?? []).filter(entry => {
        if (entry.type !== type || entry.listener !== listener || entry.capture !== isCapture(options))
          return true;
        entry.gone = true;
        return false;
      });
    }
    dispatchEvent(event) {
      const path = [this];
      if (this instanceof Node) {
        for (let at = this.parentNode; at; at = at.parentNode) path.push(at);
        if (path.at(-1) === document) path.push(windowTarget);
      }
      const outside = at => (at === windowTarget ? g : at);
      event.target = outside(this);
      event._path = path.map(outside);
      event._stopped = event._halted = false;
      if (/^(pointer|mouse)move$/.test(event.type)) miss('layout (where the pointer goes)');
      const click = clickOf(event, path);

      const hear = (at, capture) => {
        const self = (event.currentTarget = outside(at));
        for (const entry of [...(at._listeners ?? [])]) {
          if (entry.type !== event.type || entry.gone || entry.capture !== capture) continue;
          if (entry.once) at.removeEventListener(entry.type, entry.listener, capture);
          const { listener } = entry;
          guarded(() =>
            typeof listener === 'function' ? listener.call(self, event) : listener.handleEvent(event),
          );
          if (event._halted) return;
        }
        const own = capture ? undefined : self[`on${event.type}`];
        if (typeof own === 'function' && guarded(() => own.call(self, event)) === false)
          event.preventDefault();
      };
      for (const at of [...path].reverse()) if (!event._stopped) hear(at, true);
      for (const at of event.bubbles ? path : [this]) if (!event._stopped) hear(at, false);
      event.currentTarget = null;

      if (event.defaultPrevented) click?.undo?.();
      else click?.act?.();
      return !event.defaultPrevented;
    }
  }

  class Event {
    constructor(type, init = {}) {
      Object.assign(this, init);
      this.type = String(type);
      this.bubbles = !!init.bubbles;
      this.cancelable = !!init.cancelable;
      this.composed = !!init.composed;
      this.defaultPrevented = false;
      this.target = null;
      this.currentTarget = null;
      this.timeStamp = 0;
      this.isTrusted = false;
      return watched(this, () => 'event');
    }
    preventDefault() {
      if (this.cancelable) this.defaultPrevented = true;
    }
    stopPropagation() {
      this._stopped = true;
    }
    stopImmediatePropagation() {
      this._stopped = this._halted = true;
    }
    composedPath() {
      return this._path ?? [];
    }
  }
  class CustomEvent extends Event {
    constructor(type, init = {}) {
      super(type, init);
      this.detail = init.detail ?? null;
    }
  }

  /** A kind of event, with what it always has. */
  const kindOf = (Base, always) =>
    class extends Base {
      constructor(type, init) {
        super(type, { ...always, ...init });
      }
    };
  const KEYS_HELD = { ctrlKey: false, shiftKey: false, altKey: false, metaKey: false };
  const UIEvent = kindOf(Event, { detail: 0, view: null, which: 0 });
  const MouseEvent = kindOf(UIEvent, { ...KEYS_HELD, button: 0, buttons: 0, relatedTarget: null });
  // Where the pointer is depends on the layout, whatever the event was made with.
  for (const key of ['x', 'y'].concat(
    ...['client', 'page', 'screen', 'offset', 'movement'].map(of => [`${of}X`, `${of}Y`]),
  ))
    Object.defineProperty(MouseEvent.prototype, key, {
      get() {
        miss(`layout (${key} of an event)`);
        return this._at?.[key] ?? 0;
      },
      set(value) {
        (this._at ??= {})[key] = value;
      },
    });
  const PointerEvent = kindOf(MouseEvent, { pointerId: 0, pointerType: '', isPrimary: false, pressure: 0 });
  const WheelEvent = kindOf(MouseEvent, { deltaX: 0, deltaY: 0, deltaZ: 0, deltaMode: 0 });
  const DragEvent = kindOf(MouseEvent, { dataTransfer: null });
  const KeyboardEvent = kindOf(UIEvent, {
    ...KEYS_HELD, key: '', code: '', keyCode: 0, charCode: 0, location: 0, repeat: false, isComposing: false,
  });
  const InputEvent = kindOf(UIEvent, { data: null, inputType: '', isComposing: false });
  const FocusEvent = kindOf(UIEvent, { relatedTarget: null });
  const SubmitEvent = kindOf(Event, { submitter: null });

  class DataTransfer {
    constructor() {
      Object.assign(this, { _data: {}, files: [], effectAllowed: 'all', dropEffect: 'none' });
      return watched(this, () => 'dataTransfer');
    }
    get types() {
      return Object.keys(this._data);
    }
    setData(type, value) {
      this._data[type] = String(value);
    }
    getData(type) {
      return this._data[type] ?? '';
    }
    clearData(type) {
      if (type === undefined) this._data = {};
      else delete this._data[type];
    }
    setDragImage() {}
  }

  /** What a click does by itself: `act`, unless a listener prevents it, and
   *  `undo` when one does. */
  function clickOf(event, path) {
    if (event.type !== 'click' || !(event instanceof MouseEvent)) return;
    const on = path.find(
      at => at instanceof Element && ['input', 'button', 'label', 'summary', 'a'].includes(at.localName),
    );
    if (!on || on.disabled) return;

    if (isToggle(on)) {
      const group = on.type === 'radio' ? radios(on).filter(each => each.checked) : [];
      const was = on.checked;
      if (on.type === 'radio' && was) return;
      on.checked = !was;
      return {
        act() {
          for (const type of ['input', 'change']) on.dispatchEvent(new Event(type, { bubbles: true }));
        },
        undo() {
          on.checked = was;
          for (const each of group) each.checked = true;
        },
      };
    }
    // Submitting is blocked in the frame of an app: the store client does it.
    if (on.localName === 'label') return { act: () => on.control?.click() };
    if (on.localName === 'summary')
      return { act: () => on.parentNode?.localName === 'details' && on.parentNode.toggleAttribute('open') };
    if (on.localName === 'a')
      return { act: () => /^(#?|javascript:.*)$/.test(on.href) || miss('following a link') };
    if (on.type === 'reset') return { act: () => on.form?.reset() };
    if (on.hasAttribute('popovertarget') || on.hasAttribute('command'))
      return { act: () => miss('a button that opens a popover') };
  }

  // ---- Nodes ----

  const nodeLabel = node => node.localName ?? node.nodeName?.toLowerCase() ?? 'node';
  /** Counts the changes to the page, so that what follows from it is worked out
   *  once for each. */
  let version = 0;
  const ids = new Set();

  class Node extends EventTarget {
    constructor() {
      super();
      this._kids = [];
      this.parentNode = null;
      // Everything outside gets, and stores, the watched node.
      return watched(this, nodeLabel);
    }
    get ownerDocument() {
      return document;
    }
    get childNodes() {
      return list(this._kids);
    }
    get firstChild() {
      return this._kids[0] ?? null;
    }
    get lastChild() {
      return this._kids.at(-1) ?? null;
    }
    get parentElement() {
      return this.parentNode instanceof Element ? this.parentNode : null;
    }
    _beside(step) {
      const all = this.parentNode?._kids ?? [];
      return all[all.indexOf(this) + step] ?? null;
    }
    get nextSibling() {
      return this.parentNode ? this._beside(1) : null;
    }
    get previousSibling() {
      return this.parentNode ? this._beside(-1) : null;
    }
    get isConnected() {
      let at = this;
      while (at.parentNode) at = at.parentNode;
      return at === document;
    }
    getRootNode() {
      let at = this;
      while (at.parentNode) at = at.parentNode;
      return at;
    }
    hasChildNodes() {
      return this._kids.length > 0;
    }
    contains(other) {
      for (let at = other; at; at = at.parentNode) if (at === this) return true;
      return false;
    }
    get nodeValue() {
      return null;
    }
    get textContent() {
      return this._kids
        .filter(kid => !(kid instanceof Comment))
        .map(kid => kid.textContent)
        .join('');
    }
    set textContent(value) {
      this._clear();
      if (value !== null && value !== undefined && value !== '')
        this._insert(new Text(value), null);
    }
    _clear() {
      version++;
      for (const kid of this._kids) kid.parentNode = null;
      this._kids.length = 0;
    }
    _insert(node, before) {
      if (node instanceof DocumentFragment) {
        for (const kid of [...node._kids]) this._insert(kid, before);
        return;
      }
      if (node.contains(this))
        throw domError(
          'The new child element contains the parent.',
          'HierarchyRequestError',
        );
      version++;
      if (node.parentNode) node.parentNode.removeChild(node);
      const at = before ? this._kids.indexOf(before) : this._kids.length;
      this._kids.splice(at, 0, node);
      node.parentNode = this;
    }
    _need(method, node) {
      if (node instanceof Node) return;
      throw refuse(
        new TypeError(
          `Failed to execute '${method}' on 'Node': parameter 1 is not of type 'Node'.`,
        ),
      );
    }
    _own(method, node) {
      if (node?.parentNode === this) return;
      throw domError(
        `Failed to execute '${method}' on 'Node': the given node is not a child of this node.`,
        'NotFoundError',
      );
    }
    appendChild(node) {
      this._need('appendChild', node);
      this._insert(node, null);
      return node;
    }
    insertBefore(node, before) {
      this._need('insertBefore', node);
      if (before) this._own('insertBefore', before);
      if (node !== before) this._insert(node, before ?? null);
      return node;
    }
    removeChild(node) {
      this._need('removeChild', node);
      this._own('removeChild', node);
      version++;
      this._kids.splice(this._kids.indexOf(node), 1);
      node.parentNode = null;
      return node;
    }
    replaceChild(node, old) {
      this._need('replaceChild', node);
      this._own('replaceChild', old);
      this._insert(node, old);
      this.removeChild(old);
      return old;
    }
    normalize() {}
    cloneNode(deep = false) {
      const copy = this._copy();
      if (deep) for (const kid of this._kids) copy.appendChild(kid.cloneNode(true));
      return copy;
    }

    // ---- ParentNode and ChildNode ----

    get children() {
      return list(this._kids.filter(kid => kid instanceof Element));
    }
    get childElementCount() {
      return this.children.length;
    }
    get firstElementChild() {
      return this.children[0] ?? null;
    }
    get lastElementChild() {
      return this.children.at(-1) ?? null;
    }
    append(...nodes) {
      for (const node of nodes) this._insert(asNode(node), null);
    }
    prepend(...nodes) {
      const first = this.firstChild;
      for (const node of nodes) this._insert(asNode(node), first);
    }
    replaceChildren(...nodes) {
      this._clear();
      this.append(...nodes);
    }
    remove() {
      this.parentNode?.removeChild(this);
    }
    before(...nodes) {
      for (const node of nodes) this.parentNode?._insert(asNode(node), this);
    }
    after(...nodes) {
      const next = this.nextSibling;
      for (const node of nodes) this.parentNode?._insert(asNode(node), next);
    }
    replaceWith(...nodes) {
      this.before(...nodes);
      this.remove();
    }
    _all() {
      return this._kids.flatMap(kid =>
        kid instanceof Element ? [kid, ...kid._all()] : [],
      );
    }
    querySelectorAll(selector) {
      const matches = compile(selector);
      return list(this._all().filter(element => matches(element, this)));
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null;
    }
    getElementsByTagName(name) {
      const wanted = String(name).toLowerCase();
      return list(
        this._all().filter(e => wanted === '*' || e.localName.toLowerCase() === wanted),
      );
    }
    getElementsByClassName(names) {
      const wanted = String(names).split(/\s+/).filter(Boolean);
      return list(
        this._all().filter(e => wanted.every(name => e.classList.contains(name))),
      );
    }
  }

  const asNode = value => (value instanceof Node ? value : new Text(value));

  /** An array that answers as a NodeList or HTMLCollection. */
  function list(items) {
    const copy = [...items];
    Object.defineProperty(copy, 'item', { value: index => copy[index] ?? null });
    Object.defineProperty(copy, 'namedItem', {
      value: name => copy.find(e => e.id === name || e.getAttribute?.('name') === name) ?? null,
    });
    return copy;
  }

  class CharacterData extends Node {
    constructor(data) {
      super();
      this._data = String(data ?? '');
      return this;
    }
    get data() {
      return this._data;
    }
    set data(value) {
      version++;
      this._data = String(value ?? '');
    }
    get length() {
      return this._data.length;
    }
    get nodeValue() {
      return this._data;
    }
    set nodeValue(value) {
      this.data = value;
    }
    get textContent() {
      return this._data;
    }
    set textContent(value) {
      this.data = value;
    }
    _copy() {
      return new this.constructor(this._data);
    }
  }
  class Text extends CharacterData {
    get nodeType() {
      return 3;
    }
    get nodeName() {
      return '#text';
    }
  }
  class Comment extends CharacterData {
    get nodeType() {
      return 8;
    }
    get nodeName() {
      return '#comment';
    }
  }
  class DocumentFragment extends Node {
    get nodeType() {
      return 11;
    }
    get nodeName() {
      return '#document-fragment';
    }
    _copy() {
      return new DocumentFragment();
    }
    getElementById(id) {
      return this._all().find(element => element.id === String(id)) ?? null;
    }
  }

  // ---- Elements ----

  const HTML_NS = 'http://www.w3.org/1999/xhtml';
  const VOID = new Set(
    'area base br col embed hr img input link meta source track wbr'.split(' '),
  );

  const kebab = name => name.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`);

  /** `element.style`: whatever is set reads back, the rest is empty. */
  function styleOf(owner) {
    const values = {};
    const api = {
      setProperty: (name, value) => {
        version++;
        values[name] = String(value);
      },
      getPropertyValue: name => values[name] ?? '',
      removeProperty: name => {
        version++;
        const old = values[name] ?? '';
        delete values[name];
        return old;
      },
    };
    return new Proxy(api, {
      get(_, key) {
        if (typeof key === 'symbol') return undefined;
        if (key in api) return api[key];
        if (key === 'cssText')
          return Object.entries(values)
            .map(([name, value]) => `${name}: ${value};`)
            .join(' ');
        if (key === 'length') return Object.keys(values).length;
        return values[kebab(key)] ?? '';
      },
      set(_, key, value) {
        version++;
        if (key === 'cssText') {
          for (const name of Object.keys(values)) delete values[name];
          for (const part of String(value).split(';')) {
            const colon = part.indexOf(':');
            if (colon > 0)
              values[part.slice(0, colon).trim()] = part.slice(colon + 1).trim();
          }
        } else if (typeof key === 'string') values[kebab(key)] = String(value ?? '');
        return true;
      },
    });
  }

  class ClassList {
    constructor(owner) {
      this._owner = owner;
    }
    _read() {
      return [...new Set((this._owner.getAttribute('class') ?? '').split(/\s+/).filter(Boolean))];
    }
    _write(names) {
      this._owner.setAttribute('class', names.join(' '));
    }
    _check(method, names) {
      for (const name of names.map(String)) {
        if (name === '')
          throw domError(
            `Failed to execute '${method}' on 'DOMTokenList': The token provided must not be empty.`,
            'SyntaxError',
          );
        if (/\s/.test(name))
          throw domError(
            `Failed to execute '${method}' on 'DOMTokenList': The token provided ('${name}') contains HTML space characters, which are not valid in tokens.`,
            'InvalidCharacterError',
          );
      }
      return names.map(String);
    }
    add(...names) {
      this._write([...new Set([...this._read(), ...this._check('add', names)])]);
    }
    remove(...names) {
      const gone = this._check('remove', names);
      this._write(this._read().filter(name => !gone.includes(name)));
    }
    toggle(name, force) {
      this._check('toggle', [name]);
      const on = force === undefined ? !this.contains(name) : !!force;
      if (on) this.add(name);
      else this.remove(name);
      return on;
    }
    replace(old, name) {
      const had = this.contains(old);
      if (had) this._write(this._read().map(each => (each === old ? String(name) : each)));
      return had;
    }
    contains(name) {
      return this._read().includes(String(name));
    }
    item(index) {
      return this._read()[index] ?? null;
    }
    get length() {
      return this._read().length;
    }
    get value() {
      return this._owner.getAttribute('class') ?? '';
    }
    set value(value) {
      this._owner.setAttribute('class', value);
    }
    forEach(callback) {
      this._read().forEach(callback);
    }
    toString() {
      return this.value;
    }
    [Symbol.iterator]() {
      return this._read()[Symbol.iterator]();
    }
  }

  const styleElements = new Set();

  class Element extends Node {
    constructor(name, namespace = HTML_NS) {
      super();
      this.namespaceURI = namespace;
      this.localName = name;
      this._attributes = new Map();
      this._style = styleOf(this);
      this._classes = new ClassList(this);
      if (name === 'style') styleElements.add(this);
      return this;
    }
    get nodeType() {
      return 1;
    }
    get tagName() {
      return this.namespaceURI === HTML_NS ? this.localName.toUpperCase() : this.localName;
    }
    get nodeName() {
      return this.tagName;
    }
    _copy() {
      const copy = new Element(this.localName, this.namespaceURI);
      for (const [name, value] of this._attributes) copy.setAttribute(name, value);
      return copy;
    }

    // ---- Attributes ----

    getAttribute(name) {
      return this._attributes.get(String(name).toLowerCase()) ?? this._attributes.get(name) ?? null;
    }
    setAttribute(name, value) {
      const key = this.namespaceURI === HTML_NS ? String(name).toLowerCase() : String(name);
      if (key === '' || /[\s"'>/=]/.test(key))
        throw domError(
          `Failed to execute 'setAttribute' on 'Element': '${name}' is not a valid attribute name.`,
          'InvalidCharacterError',
        );
      version++;
      this._attributes.set(key, String(value));
      if (key === 'id') ids.add(String(value));
      if (key === 'style') this._style.cssText = value;
    }
    setAttributeNS(_namespace, name, value) {
      this.setAttribute(name, value);
    }
    getAttributeNS(_namespace, name) {
      return this.getAttribute(name);
    }
    hasAttribute(name) {
      return this.getAttribute(name) !== null;
    }
    hasAttributes() {
      return this._attributes.size > 0;
    }
    removeAttribute(name) {
      version++;
      if (String(name).toLowerCase() === 'style') this._style.cssText = '';
      this._attributes.delete(String(name).toLowerCase());
      this._attributes.delete(name);
    }
    toggleAttribute(name, force) {
      const on = force === undefined ? !this.hasAttribute(name) : !!force;
      if (on) this.setAttribute(name, this.getAttribute(name) ?? '');
      else this.removeAttribute(name);
      return on;
    }
    getAttributeNames() {
      return [...this._attributes.keys()];
    }
    get attributes() {
      return list([...this._attributes].map(([name, value]) => ({ name, value })));
    }
    get id() {
      return this.getAttribute('id') ?? '';
    }
    set id(value) {
      this.setAttribute('id', value);
    }
    get className() {
      return this.getAttribute('class') ?? '';
    }
    set className(value) {
      this.setAttribute('class', value);
    }
    get classList() {
      return this._classes;
    }
    set classList(value) {
      this._classes.value = value;
    }
    get style() {
      return this._style;
    }
    set style(value) {
      this._style.cssText = value;
    }
    get dataset() {
      const element = this;
      const attribute = key => `data-${kebab(key)}`;
      return new Proxy(
        {},
        {
          get: (_, key) =>
            typeof key === 'string'
              ? (element.getAttribute(attribute(key)) ?? undefined)
              : undefined,
          set: (_, key, value) => {
            element.setAttribute(attribute(key), value);
            return true;
          },
          has: (_, key) => element.hasAttribute(attribute(String(key))),
          deleteProperty: (_, key) => {
            element.removeAttribute(attribute(key));
            return true;
          },
          ownKeys: () =>
            element
              .getAttributeNames()
              .filter(name => name.startsWith('data-'))
              .map(name => name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())),
          getOwnPropertyDescriptor: (_, key) => ({
            value: element.getAttribute(attribute(String(key))) ?? undefined,
            enumerable: true,
            configurable: true,
          }),
        },
      );
    }

    // ---- Markup ----

    get innerHTML() {
      return this._kids.map(serialize).join('');
    }
    set innerHTML(markup) {
      const into = this.localName === 'template' ? this.content : this;
      into._clear();
      parseInto(into, String(markup ?? ''), this.localName);
    }
    get outerHTML() {
      return serialize(this);
    }
    set outerHTML(markup) {
      this.insertAdjacentHTML('beforebegin', markup);
      this.remove();
    }
    insertAdjacentHTML(where, markup) {
      const parsed = new DocumentFragment();
      parseInto(parsed, String(markup), this.localName);
      this._adjacent(where, parsed);
    }
    insertAdjacentElement(where, element) {
      this._need('insertAdjacentElement', element);
      this._adjacent(where, element);
      return element;
    }
    insertAdjacentText(where, text) {
      this._adjacent(where, new Text(text));
    }
    _adjacent(where, node) {
      switch (String(where).toLowerCase()) {
        case 'beforebegin':
          return this.before(node);
        case 'afterbegin':
          return this.prepend(node);
        case 'beforeend':
          return this.append(node);
        case 'afterend':
          return this.after(node);
        default:
          throw domError(`The value provided ('${where}') is not one of 'beforebegin', 'afterbegin', 'beforeend', or 'afterend'.`, 'SyntaxError');
      }
    }
    get content() {
      if (this.localName !== 'template') return undefined;
      return (this._content ??= new DocumentFragment());
    }
    get innerText() {
      if (!lookOf(this).rendered) return this.textContent;
      return textOf(this)
        .replace(/[ \t]*\n\s*/g, '\n')
        .trim();
    }
    set innerText(value) {
      this.textContent = value;
    }
    get outerText() {
      return this.textContent;
    }

    // ---- Finding ----

    get nextElementSibling() {
      let at = this.nextSibling;
      while (at && !(at instanceof Element)) at = at.nextSibling;
      return at;
    }
    get previousElementSibling() {
      let at = this.previousSibling;
      while (at && !(at instanceof Element)) at = at.previousSibling;
      return at;
    }
    matches(selector) {
      return compile(selector)(this, this.getRootNode());
    }
    closest(selector) {
      const matches = compile(selector);
      for (let at = this; at instanceof Element; at = at.parentNode)
        if (matches(at, this)) return at;
      return null;
    }

    // ---- Acting ----

    click() {
      if (!isDisabled(this))
        this.dispatchEvent(
          new PointerEvent('click', { bubbles: true, cancelable: true, composed: true, detail: 0 }),
        );
    }
    focus() {
      version++;
      if (this.isConnected) focused = this;
    }
    blur() {
      version++;
      if (focused === this) focused = undefined;
    }
    scrollIntoView() {}
    scrollTo() {}
    scroll() {}
    scrollBy() {}
    select() {}
    setSelectionRange() {}
    setPointerCapture() {}
    releasePointerCapture() {}
    setCustomValidity(message) {
      this._custom = String(message);
    }
    get validationMessage() {
      return mistakeIn(this);
    }
    get willValidate() {
      return isValidated(this);
    }
    get validity() {
      return watched({ valid: !mistakeIn(this) }, () => 'validity');
    }
    checkValidity() {
      const wrong = (this.localName === 'form' ? this._all() : [this]).filter(mistakeIn);
      for (const each of wrong) each.dispatchEvent(new Event('invalid', { cancelable: true }));
      return wrong.length === 0;
    }
    reportValidity() {
      return this.checkValidity();
    }
    // The frame of an app may not submit a form, so a browser does nothing.
    submit() {}
    requestSubmit() {}
    show() {
      this.open = true;
    }
    showModal() {
      this.open = true;
    }
    close(value) {
      if (!this.open) return;
      this.open = false;
      if (value !== undefined) this.returnValue = String(value);
      start(() => this.dispatchEvent(new Event('close')), 0, [], false);
    }
    reset() {
      if (this.localName !== 'form') return;
      if (!this.dispatchEvent(new Event('reset', { bubbles: true, cancelable: true }))) return;
      version++;
      for (const each of this._all()) each._value = each._checked = each._selected = undefined;
    }

    // ---- Layout: there is none ----

    getBoundingClientRect() {
      if (byApp('getBoundingClientRect')) miss('layout (getBoundingClientRect)');
      return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON() {} };
    }
    getClientRects() {
      if (byApp('getClientRects')) {
        miss('layout (getClientRects)');
        return list([]);
      }
      return list(lookOf(this).rendered ? [{}] : []);
    }
    get draggable() {
      return this.getAttribute('draggable') === 'true';
    }
    set draggable(on) {
      this.setAttribute('draggable', !!on);
    }
    /** Of a `<style>`. The rules are for the driver, which looks for classes. */
    get sheet() {
      if (this.localName !== 'style') return undefined;
      return byApp('sheet') ? miss('style.sheet') : { cssRules: [] };
    }

    // ---- Form fields ----

    get type() {
      const type = this.getAttribute('type');
      if (type) return FIELDS.has(this.localName) ? type.toLowerCase() : type;
      return { input: 'text', button: 'submit', select: 'select-one', textarea: 'textarea' }[this.localName] ?? '';
    }
    set type(value) {
      this.setAttribute('type', value);
    }
    get text() {
      return this.localName === 'option' ? this.textContent.replace(/\s+/g, ' ').trim() : undefined;
    }
    get options() {
      if (this.localName !== 'select') return undefined;
      return list(this._all().filter(e => e.localName === 'option'));
    }
    get selectedOptions() {
      return list((this.options ?? []).filter(option => option.selected));
    }
    get selectedIndex() {
      return (this.options ?? []).findIndex(option => option.selected);
    }
    set selectedIndex(index) {
      this.value = this.options?.[index]?.value ?? '';
    }
    /** The option a list with one choice is on. */
    _choice() {
      const { options } = this;
      if (this._value !== undefined) return options.find(option => option.value === this._value);
      return options.findLast(option => option._selected ?? option.hasAttribute('selected')) ?? options[0];
    }
    get selected() {
      const select = this.closest('select');
      if (select && !select.multiple) return select._choice() === this;
      return this._selected ?? this.hasAttribute('selected');
    }
    set selected(on) {
      version++;
      const select = this.closest('select');
      if (select && !select.multiple && on) select.value = this.value;
      else this._selected = !!on;
    }
    get checked() {
      return this._checked ?? this.hasAttribute('checked');
    }
    set checked(on) {
      version++;
      if (on && this.type === 'radio') for (const each of radios(this)) each._checked = false;
      this._checked = !!on;
    }
    get isContentEditable() {
      const at = this.closest('[contenteditable]');
      return !!at && at.getAttribute('contenteditable') !== 'false';
    }
    add(option) {
      this.append(option);
    }
    get value() {
      if (this._value !== undefined && this.localName !== 'select') return this._value;
      switch (this.localName) {
        case 'textarea':
          return this.textContent;
        case 'option':
          return this.getAttribute('value') ?? this.textContent;
        case 'select':
          return (this.multiple ? this.selectedOptions[0] : this._choice())?.value ?? '';
        default:
          return this.getAttribute('value') ?? (isToggle(this) ? 'on' : '');
      }
    }
    set value(value) {
      version++;
      if (this.localName === 'option' || isToggle(this)) this.setAttribute('value', value);
      else if (this.localName === 'input') this._value = asTyped(this.type, String(value ?? ''));
      else this._value = String(value ?? '');
    }
    get valueAsNumber() {
      return this.value === '' ? NaN : Number(this.value);
    }
    set valueAsNumber(value) {
      this.value = String(value);
    }
    get elements() {
      if (this.localName !== 'form') return undefined;
      const fields = list(this._all().filter(e => FIELDS.has(e.localName)));
      for (const field of fields)
        for (const key of [field.id, field.getAttribute('name')])
          if (key && !(key in fields)) fields[key] = this._field(key);
      return fields;
    }
    /** The field of a form with this name; of radio buttons, all of them. */
    _field(key) {
      const found = this._all().filter(
        e => FIELDS.has(e.localName) && (e.id === key || e.getAttribute('name') === key),
      );
      if (found.length < 2) return found[0];
      return Object.defineProperty(list(found), 'value', {
        get: () => found.find(each => each.checked)?.value ?? '',
        set: value => found.forEach(each => (each.checked = each.value === String(value))),
      });
    }
    get form() {
      return this.closest('form');
    }
    get labels() {
      return list(document._all().filter(e => e.localName === 'label' && e.control === this));
    }
    /** What a label is for. */
    get control() {
      if (this.localName !== 'label') return undefined;
      if (this.hasAttribute('for')) return document.getElementById(this.getAttribute('for'));
      return this._all().find(e => FIELDS.has(e.localName) && e.type !== 'hidden') ?? null;
    }
    get tabIndex() {
      return Number(this.getAttribute('tabindex') ?? -1);
    }
    set tabIndex(value) {
      this.setAttribute('tabindex', value);
    }
  }

  // ---- What a field takes ----

  const FIELDS = new Set(['input', 'select', 'textarea', 'button']);
  const isToggle = element => element.localName === 'input' && /^(checkbox|radio)$/.test(element.type);
  const isDisabled = element =>
    FIELDS.has(element.localName) && (element.disabled || !!element.closest('fieldset[disabled]'));
  /** The radio buttons of which one can be on. */
  const radios = radio =>
    (radio.form ?? radio.getRootNode())
      ._all()
      .filter(each => each.type === 'radio' && each.name === radio.name && each.localName === 'input');

  const NUMBER = /^-?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i;
  const TAKES = {
    number: NUMBER,
    date: /^\d{4,}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/,
    month: /^\d{4,}-(0[1-9]|1[0-2])$/,
    week: /^\d{4,}-W([0-4]\d|5[0-3])$/,
    time: /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,3})?)?$/,
    'datetime-local': /^\d{4,}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])[T ]([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,3})?)?$/,
  };
  /** As a browser keeps it: a date that is not a date becomes nothing. */
  function asTyped(type, value) {
    if (TAKES[type]) return TAKES[type].test(value) ? value : '';
    return value.replace(/[\r\n]/g, '');
  }

  const isValidated = element =>
    FIELDS.has(element.localName) &&
    !isDisabled(element) &&
    !element.readOnly &&
    !/^(hidden|button|reset)$/.test(element.type);

  /** What a browser says is wrong with the value of a field, or ''. */
  function mistakeIn(element) {
    if (!isValidated(element)) return '';
    if (element._custom) return element._custom;
    const { type, value } = element;
    const missing =
      type === 'radio'
        ? radios(element).some(each => each.required) && !radios(element).some(each => each.checked)
        : element.required && (isToggle(element) ? !element.checked : value === '');
    if (missing) return 'Please fill out this field.';
    if (value === '' || element.localName !== 'input' || isToggle(element)) return '';
    if (type === 'email' && !/^[^\s@,]+@[^\s@,]+$/.test(value)) return 'Please enter an email address.';
    if (type === 'url' && !/^[a-z][a-z\d+.-]*:\S+$/i.test(value)) return 'Please enter a URL.';
    if (element.pattern && !matchesAll(element.pattern, value)) return 'Please match the requested format.';
    if (!TAKES[type]) return '';

    const { min, max, step } = element;
    const [low, high, own] = type === 'number' ? [min, max, value].map(Number) : [min, max, value];
    if (min !== '' && own < low) return `Value must be ${min} or ${type === 'number' ? 'more' : 'later'}.`;
    if (max !== '' && own > high) return `Value must be ${max} or ${type === 'number' ? 'less' : 'earlier'}.`;
    if (type === 'number' && step !== 'any') {
      const by = Number(step) > 0 ? Number(step) : 1;
      const steps = (own - (Number(min) || 0)) / by;
      if (Math.abs(steps - Math.round(steps)) > 1e-6) return 'Please enter a valid value.';
    }
    return '';
  }

  function matchesAll(pattern, value) {
    try {
      return new RegExp(`^(?:${pattern})$`, 'u').test(value);
    } catch {
      return true;
    }
  }

  class FormData {
    constructor(form, submitter) {
      this._entries = [];
      for (const field of form?.elements ?? []) {
        const name = field.getAttribute('name');
        const pressed = field === submitter;
        if (!name || isDisabled(field) || (isToggle(field) && !field.checked)) continue;
        if (!pressed && /^(submit|button|reset|image)$/.test(field.type)) continue;
        if (field.type === 'file') miss('files in a form');
        else if (field.multiple && field.options)
          for (const option of field.selectedOptions) this.append(name, option.value);
        else this.append(name, field.value);
      }
      return watched(this, () => 'FormData');
    }
    append(name, value) {
      this._entries.push([String(name), typeof value === 'object' ? value : String(value)]);
    }
    delete(name) {
      this._entries = this._entries.filter(([each]) => each !== name);
    }
    set(name, value) {
      this.delete(name);
      this.append(name, value);
    }
    getAll(name) {
      return this._entries.filter(([each]) => each === name).map(([, value]) => value);
    }
    get(name) {
      return this.getAll(name)[0] ?? null;
    }
    has(name) {
      return this.getAll(name).length > 0;
    }
    forEach(callback) {
      for (const [name, value] of this._entries) callback(value, name, this);
    }
    *entries() {
      yield* this._entries;
    }
    *keys() {
      for (const [name] of this._entries) yield name;
    }
    *values() {
      for (const [, value] of this._entries) yield value;
    }
    [Symbol.iterator]() {
      return this.entries();
    }
  }

  // Properties that are an attribute under another name.
  for (const [property, attribute = property.toLowerCase()] of [
    ['title'], ['lang'], ['dir'], ['placeholder'], ['name'], ['src'], ['href'],
    ['alt'], ['htmlFor', 'for'], ['rel'], ['target'], ['min'], ['max'], ['step'],
    ['pattern'], ['autocomplete'], ['accept'], ['role'], ['action'], ['method'],
    ['label'], ['inputMode'], ['enterKeyHint'], ['srcdoc'], ['media'], ['download'],
    ['ariaLabel', 'aria-label'], ['ariaHidden', 'aria-hidden'], ['ariaLive', 'aria-live'],
    ['ariaPressed', 'aria-pressed'], ['ariaExpanded', 'aria-expanded'],
    ['contentEditable'], ['accessKey'], ['cols'], ['rows'], ['size'], ['maxLength'],
    ['colSpan'], ['rowSpan'], ['scope'], ['defaultValue', 'value'], ['popover'],
  ])
    Object.defineProperty(Element.prototype, property, {
      configurable: true,
      get() {
        return this.getAttribute(attribute) ?? '';
      },
      set(value) {
        if (value === null || value === undefined) this.removeAttribute(attribute);
        else this.setAttribute(attribute, value);
      },
    });
  for (const property of [
    'hidden', 'disabled', 'required', 'readOnly', 'multiple', 'open', 'formNoValidate', 'autofocus', 'noValidate', 'inert',
    'defaultChecked', 'indeterminate', 'spellcheck', 'loop', 'muted', 'controls',
  ])
    Object.defineProperty(Element.prototype, property, {
      configurable: true,
      get() {
        return this.hasAttribute(property);
      },
      set(value) {
        this.toggleAttribute(property, !!value);
      },
    });
  for (const property of [
    'clientWidth', 'clientHeight', 'clientTop', 'clientLeft', 'offsetWidth',
    'offsetHeight', 'offsetTop', 'offsetLeft', 'scrollWidth', 'scrollHeight',
    'scrollTop', 'scrollLeft',
  ])
    Object.defineProperty(Element.prototype, property, {
      configurable: true,
      get() {
        miss(`layout (${property})`);
        return 0;
      },
      // `scrollTop` and `scrollLeft`; the others are read-only.
      set() {},
    });

  // ---- HTML, read and written ----

  const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', times: '\u00d7', middot: '\u00b7', hellip: '\u2026', rarr: '\u2192', larr: '\u2190', copy: '\u00a9', bull: '\u2022', check: '\u2713', euro: '\u20ac' };
  const decode = text =>
    text.replace(/&(#x?[\da-f]+|\w+);/gi, (whole, name) => {
      if (name[0] !== '#') return ENTITIES[name] ?? whole;
      const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : Number(name.slice(1));
      return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : whole;
    });
  const encode = text =>
    text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  /** What an opening tag closes when it is still open, and what stops the search. */
  const CLOSES = {
    li: [['li'], ['ul', 'ol', 'menu']],
    dt: [['dt', 'dd'], ['dl']],
    dd: [['dt', 'dd'], ['dl']],
    tr: [['tr', 'td', 'th'], ['table']],
    td: [['td', 'th'], ['tr', 'table']],
    th: [['td', 'th'], ['tr', 'table']],
    tbody: [['thead', 'tbody', 'tfoot'], ['table']],
    tfoot: [['thead', 'tbody'], ['table']],
    option: [['option'], ['select', 'datalist', 'optgroup']],
  };
  const CLOSES_P = new Set(
    'address article aside blockquote div dl fieldset figure footer form h1 h2 h3 h4 h5 h6 header hr main menu nav ol p pre section table ul'.split(' '),
  );
  const RAW = new Set(['script', 'style', 'textarea', 'title']);
  const TAG = /^<([a-z][^\s/>]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/i;
  const ATTRIBUTE = /([^\s=/"'>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;

  function parseInto(root, html, context) {
    const stack = [{ node: root, name: context }];
    const top = () => stack.at(-1);
    const closeTo = (names, stops) => {
      for (let i = stack.length - 1; i > 0; i--) {
        if (names.includes(stack[i].name)) {
          stack.length = i;
          return;
        }
        if (stops.includes(stack[i].name)) return;
      }
    };
    const text = value => {
      if (value) top().node._insert(new Text(decode(value)), null);
    };
    let rest = html;

    while (rest) {
      const open = rest.indexOf('<');
      if (open !== 0) {
        text(open < 0 ? rest : rest.slice(0, open));
        rest = open < 0 ? '' : rest.slice(open);
        continue;
      }
      if (rest.startsWith('<!--')) {
        const end = rest.indexOf('-->');
        top().node._insert(new Comment(rest.slice(4, end < 0 ? undefined : end)), null);
        rest = end < 0 ? '' : rest.slice(end + 3);
        continue;
      }
      const closing = /^<\/([a-z][^\s>]*)[^>]*>/i.exec(rest);
      if (closing) {
        const name = closing[1].toLowerCase();
        closeTo([name], []);
        rest = rest.slice(closing[0].length);
        continue;
      }
      const tag = TAG.exec(rest);
      if (!tag) {
        text('<');
        rest = rest.slice(1);
        continue;
      }
      rest = rest.slice(tag[0].length);
      const inSvg = top().node instanceof Element && top().node.namespaceURI.endsWith('svg') && top().name !== 'foreignObject';
      const name = inSvg ? tag[1] : tag[1].toLowerCase();
      const namespace = inSvg || name === 'svg' ? 'http://www.w3.org/2000/svg' : HTML_NS;
      if (CLOSES[name]) closeTo(...CLOSES[name]);
      if (CLOSES_P.has(name)) closeTo(['p'], ['button', 'td', 'li', 'div']);
      if (name === 'tr' && top().name === 'table') {
        const body = new Element('tbody');
        top().node._insert(body, null);
        stack.push({ node: body, name: 'tbody' });
      }
      const element = new Element(name, namespace);
      const attributes = tag[2].replace(/\/\s*$/, '');
      for (const [, key, double, single, bare] of attributes.matchAll(ATTRIBUTE))
        element._attributes.has(key.toLowerCase()) ||
          element.setAttribute(key, decode(double ?? single ?? bare ?? ''));
      top().node._insert(element, null);
      if (VOID.has(name) || (namespace !== HTML_NS && /\/\s*$/.test(tag[2]))) continue;
      if (RAW.has(name) && namespace === HTML_NS) {
        const end = rest.toLowerCase().indexOf(`</${name}`);
        const raw = end < 0 ? rest : rest.slice(0, end);
        if (raw)
          element._insert(new Text(name === 'textarea' ? decode(raw) : raw), null);
        rest = end < 0 ? '' : rest.slice(rest.indexOf('>', end) + 1);
        continue;
      }
      stack.push({ node: name === 'template' ? element.content : element, name });
    }
  }

  function serialize(node) {
    if (node instanceof Text) return encode(node.data);
    if (node instanceof Comment) return `<!--${node.data}-->`;
    const attributes = [...node._attributes]
      .map(([name, value]) => ` ${name}="${encode(value).replace(/"/g, '&quot;')}"`)
      .join('');
    if (VOID.has(node.localName)) return `<${node.localName}${attributes}>`;
    const inside = (node.localName === 'template' ? node.content : node)._kids;
    return `<${node.localName}${attributes}>${inside.map(serialize).join('')}</${node.localName}>`;
  }

  // ---- Selectors ----

  const SIMPLE =
    /^(?:(\*|[a-z][\w-]*)|#((?:[\w-]|[^\x00-\x7f]|\\.)+)|\.((?:[\w-]|[^\x00-\x7f]|\\.)+)|\[\s*([\w-]+)\s*(?:([~|^$*]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]+))\s*(i)?\s*)?\]|:([\w-]+)(?:\(((?:[^()]|\([^()]*\))*)\))?)/i;
  const unescape = text => text?.replace(/\\(.)/g, '$1');

  const PSEUDO = {
    checked: element => (element.localName === 'option' ? element.selected : element.checked),
    disabled: isDisabled,
    enabled: element => FIELDS.has(element.localName) && !isDisabled(element),
    invalid: element =>
      element.localName === 'form' ? element._all().some(mistakeIn) : !!mistakeIn(element),
    valid: element => !PSEUDO.invalid(element),
    required: element => element.required,
    'placeholder-shown': element => element.placeholder !== '' && element.value === '',
    'focus-within': element => !!focused && element.contains(focused),
    'focus-visible': element => element === focused,
    empty: element => element._kids.length === 0,
    'first-child': element => !element.previousElementSibling,
    'last-child': element => !element.nextElementSibling,
    'only-child': element => !element.previousElementSibling && !element.nextElementSibling,
    root: element => element === document.documentElement,
    scope: (element, scope) => element === scope,
    focus: element => element === focused,
    hover: () => false,
    active: () => false,
  };

  const compiled = new Map();
  /** `selector` as a test on `(element, scope)`. One this cannot read is a miss that matches nothing. */
  function compile(selector) {
    const text = String(selector).trim();
    if (compiled.has(text)) return compiled.get(text);
    if (text === '' || /^[\d>+~,.#]?$/.test(text) || /^\d/.test(text) || /#\d/.test(text.replace(/\[[^\]]*\]/g, '')))
      throw domError(`'${selector}' is not a valid selector.`, 'SyntaxError');
    const tests = split(text).map(compileOne);
    if (tests.includes(undefined)) {
      miss(`the selector ${text}`);
      return () => false;
    }
    const test = (element, scope) => tests.some(each => each(element, scope));
    compiled.set(text, test);
    return test;
  }

  /** At the commas that are not inside brackets. */
  function split(text) {
    const parts = [''];
    let depth = 0;
    for (const c of text) {
      if (c === '(' || c === '[') depth++;
      if (c === ')' || c === ']') depth--;
      if (c === ',' && depth === 0) parts.push('');
      else parts[parts.length - 1] += c;
    }
    return parts.map(part => part.trim());
  }

  function compileOne(text) {
    /** Compounds with the combinator before each: `[{ how, tests }]`. */
    const steps = [{ how: '', tests: [] }];
    let rest = text;
    while (rest) {
      const combinator = /^\s*([>+~])\s*|^\s+/.exec(rest);
      if (combinator) {
        steps.push({ how: combinator[1] ?? ' ', tests: [] });
        rest = rest.slice(combinator[0].length);
        continue;
      }
      const part = SIMPLE.exec(rest);
      if (!part) return undefined;
      rest = rest.slice(part[0].length);
      const test = simple(part);
      if (!test) return undefined;
      steps.at(-1).tests.push(test);
    }
    if (steps.some(step => step.tests.length === 0)) return undefined;
    const fits = (step, element, scope) =>
      element instanceof Element && step.tests.every(test => test(element, scope));
    const from = (index, element, scope) => {
      if (!fits(steps[index], element, scope)) return false;
      if (index === 0) return true;
      switch (steps[index].how) {
        case '>':
          return !!element.parentNode && from(index - 1, element.parentNode, scope);
        case '+':
          return from(index - 1, element.previousElementSibling, scope);
        case '~':
          for (let at = element.previousElementSibling; at; at = at.previousElementSibling)
            if (from(index - 1, at, scope)) return true;
          return false;
        default:
          for (let at = element.parentNode; at; at = at.parentNode)
            if (from(index - 1, at, scope)) return true;
          return false;
      }
    };
    return (element, scope) => from(steps.length - 1, element, scope);
  }

  function simple([, tag, id, name, attribute, operator, double, single, bare, loose, pseudo, inside]) {
    if (tag)
      return element => tag === '*' || element.localName.toLowerCase() === tag.toLowerCase();
    if (id) return element => element.id === unescape(id);
    if (name) return element => element.classList.contains(unescape(name));
    if (attribute) {
      const fold = value => (loose ? value.toLowerCase() : value);
      const wanted = fold(double ?? single ?? bare ?? '');
      return element => {
        const raw = element.getAttribute(attribute);
        if (raw === null) return false;
        const value = fold(raw);
        switch (operator) {
          case undefined:
            return true;
          case '=':
            return value === wanted;
          case '~=':
            return value.split(/\s+/).includes(wanted);
          case '|=':
            return value === wanted || value.startsWith(`${wanted}-`);
          case '^=':
            return wanted !== '' && value.startsWith(wanted);
          case '$=':
            return wanted !== '' && value.endsWith(wanted);
          default:
            return wanted !== '' && value.includes(wanted);
        }
      };
    }
    if (['not', 'is', 'where'].includes(pseudo) && inside) {
      const tests = split(inside).map(compileOne);
      if (tests.includes(undefined)) return undefined;
      const any = (element, scope) => tests.some(test => test(element, scope));
      return pseudo === 'not' ? (element, scope) => !any(element, scope) : any;
    }
    if (pseudo === 'nth-child' && /^\s*\d+\s*$/.test(inside ?? ''))
      return element =>
        !!element.parentNode &&
        element.parentNode.children.indexOf(element) === Number(inside) - 1;
    return inside === undefined ? PSEUDO[pseudo] : undefined;
  }

  // ---- What can be seen ----
  //
  // No layout, but whether something is drawn at all: `display` and
  // `visibility`, from the styles in the page, the element and the browser.

  const HIDES = /(?:^|[;{\s])(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse))/i;
  const NOT_DRAWN = new Set(
    'head title style script template meta link noscript datalist param'.split(' '),
  );
  const BLOCKS = new Set(
    'address article aside blockquote body caption dd details dialog div dl dt fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hr legend li main menu nav ol option p pre section summary table tbody td tfoot th thead tr ul'.split(' '),
  );
  const SHOWS =
    /(?:^|[;{\s])(?:display\s*:\s*(?!none)[a-z-]|visibility\s*:\s*visible)/i;
  /** A rule that hides something, and one that shows something, that this
   *  cannot read. */
  let unreadStyle;
  let unreadShow;
  const IMPORTANT = 1e9;

  /** `display` and `visibility` in a stylesheet: `[{ property, value, weight, test }]`. */
  function readStyles(css, applies = true, found = []) {
    let rest = css.replace(/\/\*[^]*?\*\//g, '');
    for (let open; (open = rest.indexOf('{')) >= 0; ) {
      const head = rest.slice(0, open).split(';').pop().trim();
      let end = open + 1;
      for (let depth = 1; depth > 0 && end < rest.length; end++)
        depth += { '{': 1, '}': -1 }[rest[end]] ?? 0;
      const body = rest.slice(open + 1, end - 1);
      rest = rest.slice(end);

      if (/^@(media|supports|layer|container|scope)\b/i.test(head)) {
        const on = /^@media/i.test(head) ? mediaApplies(head) : /^@layer/i.test(head) || undefined;
        if (on !== false) readStyles(body, !!(applies && on), found);
        continue;
      }
      if (head[0] === '@' || /::|:(before|after)\b/.test(head)) continue;
      const tests = split(head).map(one => [one, one && !body.includes('{') ? compileOne(one) : undefined]);
      if (!applies || tests.some(([, test]) => !test)) {
        if (HIDES.test(body)) unreadStyle = head;
        if (SHOWS.test(body)) unreadShow = head;
      }
      for (const [, property, value] of body.matchAll(/(?:^|[;\s])(display|visibility)\s*:\s*([^;}]+)/gi))
        for (const [one, test] of tests)
          if (test && applies)
            found.push({
              property: property.toLowerCase(),
              value: value.trim(),
              weight: weightOf(one) + (/!\s*important/i.test(value) ? IMPORTANT : 0),
              test,
            });
    }
    return found;
  }

  /** The specificity of a selector, as one number. */
  function weightOf(selector) {
    const count = pattern => (selector.match(pattern) ?? []).length;
    return (
      count(/#[\w-]/g) * 1e6 +
      count(/\.[\w-]|\[|:(?!not|is|where)[\w-]/g) * 1e3 +
      count(/(^|[\s>+~(,])[a-z]/gi)
    );
  }

  /** Whether an `@media` counts on this page of 800 by 600, if that can be told. */
  function mediaApplies(head) {
    const parts = head.slice(6).trim().toLowerCase().split(/\s+and\s+/);
    let applies = true;
    for (const part of parts) {
      const [, side, what, size, unit] =
        /^\((min|max)-(width|height)\s*:\s*([\d.]+)(px|r?em)\)$/.exec(part) ?? [];
      // As `matchMedia` answers about what a person prefers.
      if (part === 'print' || part.startsWith('(prefers-')) return false;
      if (part === 'screen' || part === 'all') continue;
      if (!side) applies = undefined;
      else {
        const limit = Number(size) * (unit === 'px' ? 1 : 16);
        const own = what === 'width' ? g.innerWidth : g.innerHeight;
        if (side === 'min' ? own < limit : own > limit) return false;
      }
    }
    return applies;
  }

  let sheets = { css: '', rules: [] };
  function styles() {
    const css = [...styleElements]
      .filter(element => element.isConnected)
      .map(element => element.textContent)
      .join('\n');
    if (css !== sheets.css) sheets = { css, rules: readStyles(css) };
    return sheets.rules;
  }

  function valueOf(property, element, rules) {
    let weight = -1;
    let value;
    for (const rule of rules)
      if (rule.property === property && rule.weight >= weight && rule.test(element, document))
        ({ weight, value } = rule);
    const own = element.style.getPropertyValue(property);
    return own && (weight < IMPORTANT || own.includes('!')) ? own : value;
  }

  /** What a browser hides by itself. A style can show it again. */
  const isPutAway = element =>
    NOT_DRAWN.has(element.localName) ||
    element.hasAttribute('hidden') ||
    element.hasAttribute('popover') ||
    (element.localName === 'dialog' && !element.hasAttribute('open')) ||
    (element.localName === 'input' && element.type === 'hidden');

  let looks = { version: -1 };
  /** `{ rendered, visible, display }` of an element. */
  function lookOf(element) {
    if (looks.version !== version) looks = { version, of: new Map(), rules: styles() };
    const known = looks.of.get(element);
    if (known) return known;

    const { parentNode: parent } = element;
    const above =
      parent instanceof Element ? lookOf(parent) : { rendered: parent === document, visible: true };
    const display =
      valueOf('display', element, looks.rules) ?? (isPutAway(element) ? 'none' : '');
    const visibility = valueOf('visibility', element, looks.rules);
    const folded =
      parent instanceof Element &&
      parent.localName === 'details' &&
      !parent.open &&
      element.localName !== 'summary';
    const look = {
      rendered: above.rendered && !folded && !/^none\b/.test(display),
      visible: visibility ? /^visible/.test(visibility) : above.visible,
      display,
    };
    looks.of.set(element, look);
    return look;
  }

  /** The text of an element as it is drawn, with a line for each block. */
  function textOf(element) {
    const look = lookOf(element);
    return (look.text ??= readText(element, look));
  }
  function readText(element, { visible, display }) {
    const apart = /flex|grid/.test(display);
    let text = '';
    for (const kid of element.localName === 'textarea' ? [] : element._kids) {
      if (kid instanceof Text) text += visible ? kid.data.replace(/\s+/g, ' ') : '';
      if (!(kid instanceof Element)) continue;
      if (kid.localName === 'br') text += '\n';
      const look = lookOf(kid);
      if (!look.rendered) continue;
      const block =
        apart || (look.display ? !/^(inline|contents)/.test(look.display) : BLOCKS.has(kid.localName));
      text += block ? `\n${textOf(kid)}\n` : textOf(kid);
    }
    return text;
  }

  // ---- The document and the window ----

  let focused;

  class Document extends Node {
    get nodeType() {
      return 9;
    }
    get nodeName() {
      return '#document';
    }
    get ownerDocument() {
      return null;
    }
    get documentElement() {
      return this._kids[0];
    }
    get head() {
      return this.documentElement._kids[0];
    }
    get body() {
      return this.documentElement._kids[1];
    }
    get activeElement() {
      return focused?.isConnected ? focused : this.body;
    }
    get defaultView() {
      return g;
    }
    get location() {
      return g.location;
    }
    get cookie() {
      throw domError(
        "Failed to read the 'cookie' property from 'Document': The document is sandboxed and lacks the 'allow-same-origin' flag.",
        'SecurityError',
      );
    }
    set cookie(_) {
      throw domError(
        "Failed to set the 'cookie' property on 'Document': The document is sandboxed and lacks the 'allow-same-origin' flag.",
        'SecurityError',
      );
    }
    createElement(name) {
      const text = String(name);
      if (!/^[a-z][^\s/>\0]*$/i.test(text))
        throw domError(
          `Failed to execute 'createElement' on 'Document': The tag name provided ('${text}') is not a valid name.`,
          'InvalidCharacterError',
        );
      return new Element(text.toLowerCase());
    }
    createElementNS(namespace, name) {
      return new Element(String(name), namespace);
    }
    createTextNode(text) {
      return new Text(text);
    }
    createComment(text) {
      return new Comment(text);
    }
    createDocumentFragment() {
      return new DocumentFragment();
    }
    getElementById(id) {
      return this._all().find(element => element.id === String(id)) ?? null;
    }
    importNode(node, deep) {
      return node.cloneNode(deep);
    }
    adoptNode(node) {
      node.remove();
      return node;
    }
    hasFocus() {
      return false;
    }
  }

  const document = new Document();
  Object.assign(document, {
    title: 'App',
    readyState: 'interactive',
    visibilityState: 'visible',
    hidden: false,
    characterSet: 'UTF-8',
    compatMode: 'CSS1Compat',
    adoptedStyleSheets: [],
    fullscreenElement: null,
    fullscreenEnabled: true,
  });
  const page = new Element('html');
  document._insert(page, null);
  page.append(new Element('head'), new Element('body'));
  const root = new Element('div');
  root.id = ROOT_ID;
  document.body.append(root);

  const put = (name, value) =>
    Object.defineProperty(g, name, {
      value,
      configurable: true,
      writable: true,
      enumerable: false,
    });

  /** A name for `instanceof`: elements with one of these tags. */
  const tagged = tags => {
    const kind = function () {
      throw refuse(new TypeError('Illegal constructor'));
    };
    // What is put on it, or taken from it, is that of every element.
    kind.prototype = Element.prototype;
    return Object.defineProperty(kind, Symbol.hasInstance, {
      value: value => value instanceof Element && tags.includes(value.localName),
    });
  };

  /** Two ends of a line: what goes in at one comes out at the other, later. */
  class MessageChannel {
    constructor() {
      const port = other => ({
        onmessage: null,
        start() {},
        close() {},
        postMessage: data => void start(() => this[other].onmessage?.({ data }), 0, [], false),
      });
      this.port1 = port('port2');
      this.port2 = port('port1');
    }
  }

  const windowTarget = new EventTarget();
  const environment = {
    window: g,
    self: g,
    frames: g,
    // Another object than the window: this is a frame.
    parent: { postMessage() {} },
    top: { postMessage() {} },
    document,
    EventTarget, Event, CustomEvent,
    UIEvent, MouseEvent, PointerEvent, KeyboardEvent, InputEvent, FocusEvent, WheelEvent,
    DragEvent, SubmitEvent, DataTransfer, FormData, MessageChannel,
    Node, Element, Text, Comment, Document, DocumentFragment, CharacterData,
    HTMLElement: class {
      static [Symbol.hasInstance](value) {
        return value instanceof Element && value.namespaceURI === HTML_NS;
      }
    },
    SVGElement: class {
      static [Symbol.hasInstance](value) {
        return value instanceof Element && value.namespaceURI !== HTML_NS;
      }
    },
    HTMLInputElement: tagged(['input']),
    HTMLButtonElement: tagged(['button']),
    HTMLSelectElement: tagged(['select']),
    HTMLOptionElement: tagged(['option']),
    HTMLTextAreaElement: tagged(['textarea']),
    HTMLFormElement: tagged(['form']),
    HTMLAnchorElement: tagged(['a']),
    HTMLImageElement: tagged(['img']),
    HTMLCanvasElement: tagged(['canvas']),
    HTMLDivElement: tagged(['div']),
    HTMLTemplateElement: tagged(['template']),
    HTMLDialogElement: tagged(['dialog']),
    Image: function (width, height) {
      const image = new Element('img');
      if (width !== undefined) image.setAttribute('width', width);
      if (height !== undefined) image.setAttribute('height', height);
      return image;
    },
    Option: function (text = '', value, byDefault = false, selected = false) {
      const option = new Element('option');
      option.textContent = text;
      if (value !== undefined) option.value = value;
      if (byDefault) option.setAttribute('selected', '');
      if (selected) option.selected = true;
      return option;
    },
    addEventListener: (...args) => windowTarget.addEventListener(...args),
    removeEventListener: (...args) => windowTarget.removeEventListener(...args),
    dispatchEvent: event => windowTarget.dispatchEvent(event),
    postMessage() {},
    innerWidth: 800,
    innerHeight: 600,
    outerWidth: 800,
    outerHeight: 600,
    devicePixelRatio: 1,
    scrollX: 0,
    scrollY: 0,
    scrollTo() {},
    scrollBy() {},
    focus() {},
    blur() {},
    origin: 'null',
    isSecureContext: true,
    location: watched(
      { href: 'about:srcdoc', origin: 'null', protocol: 'about:', host: '', hostname: '', port: '', pathname: 'srcdoc', search: '', hash: '', toString: () => 'about:srcdoc' },
      () => 'location',
    ),
    navigator: watched(
      { userAgent: '', language: 'en', languages: ['en'], onLine: true, platform: '', maxTouchPoints: 0, hardwareConcurrency: 1, cookieEnabled: false, vendor: '' },
      () => 'navigator',
    ),
    matchMedia: query => {
      const target = watched(new EventTarget(), () => 'matchMedia');
      return Object.assign(target, {
        media: String(query),
        matches: false,
        addListener() {},
        removeListener() {},
      });
    },
    getComputedStyle: element =>
      new Proxy(
        {},
        {
          get: (_, key) => {
            if (typeof key !== 'string') return undefined;
            // What the store client asks, to tell the theme.
            if (key !== 'colorScheme') {
              if (!byApp('getComputedStyle'))
                return key === 'visibility' && !lookOf(element).visible ? 'hidden' : '';
              miss('layout (getComputedStyle)');
            }
            return key === 'getPropertyValue' ? () => '' : '';
          },
        },
      ),
    alert() {},
    confirm() {
      miss('confirm()');
      return false;
    },
    prompt() {
      miss('prompt()');
      return null;
    },
    open: () => null,
    // The frame's policy is `connect-src 'none'`: a browser refuses this too.
    fetch: () =>
      Promise.reject(
        refuse(
          new TypeError(
            'Failed to fetch. An app has no network of its own: use the store.',
          ),
        ),
      ),
  };
  for (const [name, value] of Object.entries(environment)) put(name, value);

  for (const name of ['localStorage', 'sessionStorage'])
    Object.defineProperty(g, name, {
      configurable: true,
      get() {
        throw domError(
          `Failed to read the '${name}' property from 'Window': The document is sandboxed and lacks the 'allow-same-origin' flag. Keep data in resources, or a preference with store.ui.setPreference.`,
          'SecurityError',
        );
      },
    });

  // ---- Intl: formats plainly ----

  if (g.Intl === undefined) {
    const formatter = (kind, api) =>
      function (_, options) {
        writesPlainly(options);
        return new Proxy(api, {
          get: (object, key) =>
            typeof key === 'symbol' || key in object
              ? object[key]
              : miss(`Intl.${kind}.${key}`),
        });
      };
    const kinds = {
      NumberFormat: { format: value => String(value) },
      DateTimeFormat: {
        format: value => new Date(value ?? Date.now()).toISOString(),
        resolvedOptions: () => ({ locale: 'en', timeZone: 'UTC', calendar: 'gregory' }),
      },
      RelativeTimeFormat: { format: (value, unit) => `${value} ${unit}` },
      PluralRules: { select: value => (value === 1 ? 'one' : 'other') },
      ListFormat: { format: values => [...values].join(', ') },
      Collator: { compare: (a, b) => (String(a) < String(b) ? -1 : a === b ? 0 : 1) },
    };
    put(
      'Intl',
      new Proxy(
        Object.fromEntries(Object.entries(kinds).map(([kind, api]) => [kind, formatter(kind, api)])),
        {
          get: (object, key) =>
            typeof key === 'symbol' || key in object ? object[key] : miss(`Intl.${key}`),
        },
      ),
    );
  }

  // ---- Time: timers fire in order, at once ----

  let now = 0;
  let nextTimer = 1;
  const timers = new Map();
  const start = (callback, delay, args, every) => {
    const id = nextTimer++;
    const wait = Math.max(every ? 1 : 0, Number(delay) || 0);
    timers.set(id, { at: now + wait, callback, args, every: every ? wait : undefined });
    return id;
  };
  const stop = id => {
    timers.delete(id);
  };
  if (desk) {
    // Time passes for the app too: a stopwatch reads the clock.
    const Frozen = Date;
    const began = Frozen.now();
    const today = () => began + Math.round(now);
    put(
      'Date',
      new Proxy(Frozen, {
        construct: (target, args, as) => Reflect.construct(target, args.length ? args : [today()], as),
        apply: () => new Date(today()).toString(),
        get: (target, key) => (key === 'now' ? today : Reflect.get(target, key)),
      }),
    );
  }
  put('setTimeout', (callback, delay, ...args) => start(callback, delay, args, false));
  put('setInterval', (callback, delay, ...args) => start(callback, delay, args, true));
  put('clearTimeout', stop);
  put('clearInterval', stop);
  put('requestAnimationFrame', callback => start(() => callback(now), 16, [], false));
  put('cancelAnimationFrame', stop);
  put('requestIdleCallback', callback =>
    start(() => callback({ didTimeout: false, timeRemaining: () => 10 }), 1, [], false),
  );
  put('cancelIdleCallback', stop);
  if (typeof g.queueMicrotask !== 'function')
    put('queueMicrotask', callback => void Promise.resolve().then(() => callback()));
  g.__atomicClock.monotonic = () => now;
  put('performance', watched({ now: () => now, timeOrigin: Date.now() }, () => 'performance'));

  /** Fires the next timer that is due before `until`. False when there is none. */
  function fire(until = Infinity) {
    let next;
    for (const [id, timer] of timers)
      if (timer.at <= until && (!next || timer.at < next.timer.at)) next = { id, timer };
    if (!next) return false;
    const { id, timer } = next;
    now = Math.max(now, timer.at);
    if (timer.every === undefined) timers.delete(id);
    else timer.at = now + timer.every;
    if (typeof timer.callback === 'function') guarded(() => timer.callback(...timer.args));
    return true;
  }
  put('__atomicNextTimer', () => fire(desk ? OPEN_MS : Infinity));

  /** How long an app that somebody uses may take to open, on its own clock. */
  const OPEN_MS = 8000;
  /** The most timers in one `wait`, and how long it may really take. */
  const MOST_CALLS = 20_000;
  const MOST_REAL_MS = 600;
  // What the driver of a try lets time pass with, as `checkClock.js`.
  put('__checkClock', {
    async skip(ms, rest) {
      const from = now;
      const started = __hostNow();
      for (let calls = 0; ; calls++) {
        if (calls >= MOST_CALLS || __hostNow() - started > MOST_REAL_MS) return now - from;
        if (!fire(from + ms)) break;
        await rest();
      }
      now = Math.max(now, from + ms);
      return now - from;
    },
  });

  // A check need not repeat, so random values may be random.
  put('__atomicEntropy', () => __hostEntropy());

  // The engine writes numbers and dates plainly, in no language. Not a fault,
  // but a text with one in it may be there for real.
  const plainly = { numbers: false, words: false };
  function writesPlainly(options) {
    plainly.numbers = true;
    if (/month|weekday|era|dateStyle|timeZoneName|unit/.test(Object.keys(options ?? {}).join()))
      plainly.words = true;
  }
  if (desk)
    for (const [proto, name] of [
      [Number.prototype, 'toLocaleString'],
      [Date.prototype, 'toLocaleString'],
      [Date.prototype, 'toLocaleDateString'],
      [Date.prototype, 'toLocaleTimeString'],
    ]) {
      const own = proto[name];
      proto[name] = function (...args) {
        writesPlainly(args[1]);
        return own.apply(this, args);
      };
    }

  const logged = [];
  g.console = watched(
    {
      ...g.console,
      error: (...args) => {
        desk?.hears({ type: '__atomic_plugin_console', message: inWords(args).slice(0, 1000) });
        if (logged.length < 5)
          logged.push(inWords(args).slice(0, 300));
      },
    },
    () => 'console',
  );
  function inWords(args) {
    return args
      .map(arg => (arg instanceof Error ? `${arg.name}: ${arg.message}` : typeof arg === 'string' ? arg : JSON.stringify(arg)))
      .join(' ');
  }

  // ---- Everything else a browser has ----

  const lacking = (object, key, what) => {
    try {
      if (key in object) return;
      Object.defineProperty(object, key, {
        configurable: true,
        enumerable: false,
        get: () => miss(what),
        set(value) {
          Object.defineProperty(this, key, {
            value,
            configurable: true,
            writable: true,
            enumerable: true,
          });
        },
      });
    } catch {
      // Not ours to extend.
    }
  };
  for (const path of builtIns) {
    const parts = path.split('.');
    const key = parts.pop();
    let object = g;
    for (const part of parts) object = object?.[part];
    if (object !== undefined && object !== null) lacking(object, key, path);
  }
  for (const name of windowNames)
    /^on[a-z]+$/.test(name) ? (g[name] ??= null) : lacking(g, name, name);

  // ---- The store: the real client, answered without data ----

  // Of `spec` it knows the app, its tables and their columns: definitions, not
  // data. What the app writes stays in there. The browser's check uses the same.
  // In a try it is there before the app and stays after it.
  let host;
  const hosted = () =>
    (host ??= (desk?.host ?? g.__checkHost)(spec, {
      changed: subject => tell({ type: 'atomic.view.change', subject }),
    }));
  const listeners = new Set();
  const tell = message =>
    Promise.resolve().then(() => {
      for (const listener of listeners) listener({ data: { version: 1, ...message } });
    });
  g.__atomicHostPort = Promise.resolve({
    addEventListener: (_, listener) => listeners.add(listener),
    start() {},
    postMessage: message => {
      // The driver waits like this after a step, and between two looks at what
      // is not there yet: waiting takes no time here, but each look does.
      if (message?.type === '__atomic_check_wait')
        return start(() => tell({ type: '__atomic_check_waited' }), 100, [], false);
      if (message?.type === '__atomic_check_listed') return hosted().listed(message);
      desk?.hears(stringify(message) ?? 'null');
      if (message?.type !== 'atomic.view.request') return;
      const { id, op, args } = message;
      const answer = hosted().answer({ ...args, id, op });
      // A copy: the app gets no hold of what the store keeps.
      tell({ type: 'atomic.view.response', ...parse(stringify(answer)) });
    },
  });

  // ---- The verdict ----

  // As the browser's own check words it (`verdictOfFailure`).
  const NO_DATA =
    'The app loaded, then asked while opening for something the check does not have: data, a file or another service. So it could not tell whether the app works beyond that point. No error was found in the code that ran before it.';
  let noData = NO_DATA;
  /** The rule of both hosts for a value that was made up (`checkAnswers.js`). */
  let isAboutExample;
  let isUnknownColumn;
  let source = '';
  let sourceLines = [];

  /** Unhandled rejections, in order. */
  const rejections = new Map();

  function place(stack) {
    const at = /\bplugin:(\d+)(?::(\d+))?/.exec(stack);
    // The very start is what the engine says when it does not know where.
    return at && at[0] !== 'plugin:1:1' ? { line: Number(at[1]), ...(at[2] ? { column: Number(at[2]) } : {}) } : {};
  }

  const unknown = (message, more = {}) => ({ verdict: 'could not tell', message, ...more });

  /** What an error means. `phase`: `parse`, `load` or `view`. */
  function judge(error, phase) {
    const isError = error instanceof Error;
    const message = isError ? `${error.name}: ${error.message}` : String(error);
    const stack = isError ? String(error.stack ?? '') : '';
    const at = place(stack);
    const could = why => unknown(`${why} The error was: ${message}`, at);

    if (message.includes(noData)) return { ...unknown(NO_DATA), noData: true };

    // Only a regular expression is refused without a place in the source.
    if (
      error instanceof SyntaxError &&
      (phase === 'parse' ? !/\bplugin:\d/.test(stack) : /\bRegExp \(native\)/.test(stack))
    )
      return could('The check could not read a regular expression, and it does not know every form a browser knows.');
    if (
      phase === 'parse' &&
      /^\s*@\w|\bimport\s+(defer|source)\b/.test(sourceLines[at.line - 1] ?? '')
    )
      return could('The check does not know all of the newest syntax.');

    const wanted = /could not load module '([^']*)'/.exec(message)?.[1];
    if (wanted !== undefined) {
      if (/^(https?:|blob:|data:|\/\/)/.test(wanted))
        return unknown(
          `The app imports ${wanted}, and the check has no network. An app is one module with nothing to import; put the code in it.`,
        );
      return {
        verdict: 'broken',
        message: `The app imports '${wanted}', which does not exist in its frame. An app is one module without npm packages or other files.`,
      };
    }

    if (isError && error.name === 'InternalError')
      return could('The app needed more stack or memory than the check has.');

    const faithful = isError && asInBrowser.has(error);
    if (!faithful) {
      const top = stack.split('\n').find(line => /\((?!native)|at [\w.]+:\d/.test(line)) ?? '';
      if (/\bcheck:\d/.test(top))
        return could("The check's stand-in for a web page could not follow this.");
      const name = /^ReferenceError: '?([\w$]+)'? is not defined/.exec(message)?.[1];
      if (name && ids.has(name))
        return could(`${name} is the id of an element, which a browser also offers as a variable.`);
    }
    if (missed.size > 0 && !faithful && phase !== 'parse')
      return could(
        `The app used something the check does not have (${[...missed].join(', ')}), so this error may not happen in a browser.`,
      );
    // Which columns there are is not made up, and no answer brings one back.
    if (isUnknownColumn?.(message)) return { verdict: 'broken', message, unknownColumn: true, ...at };
    // As `isCertain` in the browser's check: no answer brings back a name.
    if (host?.limited() && phase !== 'parse' && !/^ReferenceError/.test(message))
      return could('The app asked for something the check does not have, so that may be why it stopped.');

    const aboutExample = !!spec.filled && isAboutExample(message);

    return { verdict: 'broken', message, ...(aboutExample ? { aboutExample } : {}), ...at };
  }

  return {
    root,
    fire,
    /** Before the app's module: forgets what loading the store client touched. */
    begin(text, noDataMessage, aboutExample, unknownColumn) {
      source = text;
      isAboutExample = aboutExample;
      isUnknownColumn = unknownColumn;
      sourceLines = text.split('\n');
      noData = noDataMessage;
      // The driver has one that finds nothing without a layout.
      if (desk) document.elementFromPoint = () => miss('layout (elementFromPoint)') ?? null;
      missed.clear();
      logged.length = 0;
    },
    /** Called by the runtime for every rejection nobody handles (yet). */
    rejection(promise, reason, handled) {
      if (handled) rejections.delete(promise);
      else rejections.set(promise, reason);
    },
    judge: (error, phase) => stringify(judge(error, phase)),

    // ---- For a try ----

    fireNext: () => fire(),
    /** The rejections that nobody handled by now. False when there are none. */
    reject() {
      const reasons = [...rejections.values()];
      rejections.clear();
      reasons.forEach(uncaught);
      return reasons.length > 0;
    },
    now: () => now,
    after: (ms, callback) => start(() => callback(), ms, [], false),
    tell: message => tell(parse(message)),
    missed: () => [...missed],
    plainly,
    unreadStyle: () => unreadStyle,
    /** The rule that may show `text` in a browser, when it is in the page and
     *  hidden here. */
    mayShow(text) {
      const plain = value => String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
      const has = value => plain(value).includes(plain(text));
      if (!unreadShow) return undefined;
      const hidden = document.body._all().some(
        element =>
          !NOT_DRAWN.has(element.localName) &&
          !(lookOf(element).rendered && lookOf(element).visible) &&
          (has(element.textContent) ||
            has(element.value) ||
            ['aria-label', 'title', 'alt', 'placeholder', 'name', 'id'].some(name => has(element.getAttribute(name)))),
      );
      return hidden ? unreadShow : undefined;
    },

    noView: () =>
      JSON.stringify({
        verdict: 'broken',
        message: 'The module exports no view() function. Write: export async function view({ root, store }) { ... }',
      }),
    stuck: () =>
      JSON.stringify(
        unknown(
          'view() never finished: it waits for something that does not happen by itself, such as a click.',
        ),
      ),
    /** The verdict on a view that finished. */
    finished() {
      const notes = [...missed];
      const more = {
        ...(notes.length ? { notChecked: notes } : {}),
        ...(logged.length ? { console: logged } : {}),
      };
      let unread;
      for (const reason of rejections.values()) {
        const verdict = judge(reason, 'view');
        if (verdict.verdict === 'broken')
          return JSON.stringify({ ...verdict, afterOpening: true, ...more });
        unread ??= verdict;
      }
      const children = root.childElementCount;
      if (children === 0 && root.textContent.trim() === '') {
        return JSON.stringify(
          notes.length || unread
            ? { ...unknown(`The app drew nothing in the check. ${notes.length ? `It used something the check does not have: ${notes.join(', ')}.` : 'It asked for data, and the check has none.'}`), ...more }
            : { verdict: 'blank', message: 'The app ran without an error but drew nothing in root, so a person sees an empty panel. Draw a heading and a way to add the first row, also when there are no rows yet.', ...more },
        );
      }
      return JSON.stringify({ verdict: 'ok', children, ...(unread ? { unread: unread.message } : {}), ...more });
    },
  };
})();
