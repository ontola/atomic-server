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

  /** `target`, reporting a read of a member it lacks and a browser has. */
  function watched(target, label) {
    return new Proxy(target, {
      get(object, key, receiver) {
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

  class EventTarget {
    addEventListener(type, listener) {
      if (!listener) return;
      this._listeners ??= [];
      this._listeners.push({ type: String(type), listener });
    }
    removeEventListener(type, listener) {
      this._listeners = (this._listeners ?? []).filter(
        entry => entry.type !== type || entry.listener !== listener,
      );
    }
    dispatchEvent(event) {
      event.target ??= this;
      for (let at = this; at; at = event.bubbles ? at.parentNode : undefined) {
        event.currentTarget = at;
        for (const { type, listener } of [...(at._listeners ?? [])])
          if (type === event.type)
            typeof listener === 'function'
              ? listener.call(at, event)
              : listener.handleEvent(event);
        const own = at[`on${event.type}`];
        if (typeof own === 'function') own.call(at, event);
        if (event._stopped) break;
      }
      return !event.defaultPrevented;
    }
  }

  class Event {
    constructor(type, init = {}) {
      Object.assign(this, init);
      this.type = String(type);
      this.bubbles = !!init.bubbles;
      this.cancelable = !!init.cancelable;
      this.defaultPrevented = false;
      this.timeStamp = 0;
      this.isTrusted = false;
    }
    preventDefault() {
      if (this.cancelable) this.defaultPrevented = true;
    }
    stopPropagation() {
      this._stopped = true;
    }
    stopImmediatePropagation() {
      this._stopped = true;
    }
  }
  class CustomEvent extends Event {
    constructor(type, init = {}) {
      super(type, init);
      this.detail = init.detail ?? null;
    }
  }

  // ---- Nodes ----

  const nodeLabel = node => node.localName ?? node.nodeName?.toLowerCase() ?? 'node';
  /** Whether markup was written as HTML, which a browser repairs further. */
  let parsedMarkup = false;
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
        values[name] = String(value);
      },
      getPropertyValue: name => values[name] ?? '',
      removeProperty: name => {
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

  class Element extends Node {
    constructor(name, namespace = HTML_NS) {
      super();
      this.namespaceURI = namespace;
      this.localName = name;
      this._attributes = new Map();
      this._style = styleOf(this);
      this._classes = new ClassList(this);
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
      return this.textContent;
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
      this.dispatchEvent(new Event('click', { bubbles: true, cancelable: true }));
    }
    focus() {
      if (this.isConnected) focused = this;
    }
    blur() {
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
    setCustomValidity() {}
    checkValidity() {
      return true;
    }
    reportValidity() {
      return true;
    }
    show() {
      this.open = true;
    }
    showModal() {
      this.open = true;
    }
    close() {
      this.open = false;
    }
    reset() {}

    // ---- Layout: there is none ----

    getBoundingClientRect() {
      miss('layout (getBoundingClientRect)');
      return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON() {} };
    }
    getClientRects() {
      miss('layout (getClientRects)');
      return list([]);
    }

    // ---- Form fields ----

    get type() {
      const type = this.getAttribute('type');
      if (type) return type;
      return { input: 'text', button: 'submit', select: 'select-one', textarea: 'textarea' }[this.localName] ?? '';
    }
    set type(value) {
      this.setAttribute('type', value);
    }
    get options() {
      if (this.localName !== 'select') return undefined;
      return list(this._all().filter(e => e.localName === 'option'));
    }
    get selectedOptions() {
      return list((this.options ?? []).filter(option => option.value === this.value));
    }
    get selectedIndex() {
      return (this.options ?? []).findIndex(option => option.value === this.value);
    }
    set selectedIndex(index) {
      this._value = this.options?.[index]?.value ?? '';
    }
    add(option) {
      this.append(option);
    }
    get value() {
      if (this._value !== undefined) {
        if (this.localName !== 'select') return this._value;
        if (this.options.some(option => option.value === this._value)) return this._value;
        return '';
      }
      switch (this.localName) {
        case 'textarea':
          return this.textContent;
        case 'option':
          return this.getAttribute('value') ?? this.textContent;
        case 'select': {
          const options = this.options;
          return (options.find(option => option.selected) ?? options[0])?.value ?? '';
        }
        default:
          return this.getAttribute('value') ?? '';
      }
    }
    set value(value) {
      if (this.localName === 'option') this.setAttribute('value', value);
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
      const fields = list(
        this._all().filter(e =>
          ['input', 'select', 'textarea', 'button'].includes(e.localName),
        ),
      );
      for (const field of fields)
        for (const key of [field.id, field.getAttribute('name')])
          if (key && !(key in fields)) fields[key] = field;
      return fields;
    }
    get form() {
      return this.closest('form');
    }
    get labels() {
      return list([]);
    }
    get tabIndex() {
      return Number(this.getAttribute('tabindex') ?? -1);
    }
    set tabIndex(value) {
      this.setAttribute('tabindex', value);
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
    'hidden', 'disabled', 'checked', 'required', 'readOnly', 'multiple',
    'selected', 'open', 'autofocus', 'noValidate', 'draggable', 'inert',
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
    parsedMarkup = true;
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
      const inSvg = top().node.namespaceURI?.endsWith('svg') && top().name !== 'foreignObject';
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
    checked: element => element.checked || element.selected,
    disabled: element => element.disabled,
    enabled: element => !element.disabled,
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

  /** `selector` as a test on `(element, scope)`. One this cannot read is a miss that matches nothing. */
  function compile(selector) {
    const text = String(selector).trim();
    if (text === '' || /^[\d>+~,.#]?$/.test(text) || /^\d/.test(text) || /#\d/.test(text.replace(/\[[^\]]*\]/g, '')))
      throw domError(`'${selector}' is not a valid selector.`, 'SyntaxError');
    const unread = () => {
      miss(`the selector ${text}`);
      return () => false;
    };
    const groups = split(text);
    const tests = [];
    for (const group of groups) {
      const test = compileOne(group);
      if (!test) return unread();
      tests.push(test);
    }
    return (element, scope) => tests.some(test => test(element, scope));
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
  const tagged = tags =>
    class {
      static [Symbol.hasInstance](value) {
        return value instanceof Element && tags.includes(value.localName);
      }
    };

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
    UIEvent: Event, MouseEvent: Event, PointerEvent: Event, KeyboardEvent: Event,
    InputEvent: Event, FocusEvent: Event, WheelEvent: Event, SubmitEvent: Event,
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
    Option: function (text = '', value) {
      const option = new Element('option');
      option.textContent = text;
      if (value !== undefined) option.value = value;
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
    getComputedStyle: () =>
      new Proxy(
        {},
        {
          get: (_, key) => {
            if (typeof key !== 'string') return undefined;
            // What the store client asks, to tell the theme.
            if (key !== 'colorScheme') miss('layout (getComputedStyle)');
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
      function () {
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
    if (typeof timer.callback === 'function') timer.callback(...timer.args);
    return true;
  }
  put('__atomicNextTimer', () => fire());

  // A check need not repeat, so random values may be random.
  put('__atomicEntropy', () => __hostEntropy());

  const logged = [];
  g.console = watched(
    {
      ...g.console,
      error: (...args) => {
        if (logged.length < 5)
          logged.push(
            args
              .map(arg => (arg instanceof Error ? `${arg.name}: ${arg.message}` : typeof arg === 'string' ? arg : JSON.stringify(arg)))
              .join(' ')
              .slice(0, 300),
          );
      },
    },
    () => 'console',
  );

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

  const listeners = new Set();
  g.__atomicHostPort = Promise.resolve({
    addEventListener: (_, listener) => listeners.add(listener),
    start() {},
    postMessage: message => {
      if (message?.type !== 'atomic.view.request') return;
      const { id, op, args } = message;
      const answer = fromSchema(op, args) ?? g.__checkAnswer({ ...args, id, op }, spec);
      Promise.resolve().then(() => {
        for (const listener of listeners)
          listener({ data: { type: 'atomic.view.response', version: 1, ...answer, id } });
      });
    },
  });

  /**
   * What the app's own row class and its fields say, when the caller sent them
   * along: definitions, not data. An app looks up its columns by name first
   * thing, and refusing that would leave every such app unchecked.
   */
  function fromSchema(op, args) {
    const schema = spec.schema;
    if (!schema) return undefined;
    if (op === 'data') return { result: { table: spec.table, rowClass: schema.rowClass } };
    const known = subject => schema.resources[subject];
    if (op === 'get' && known(args.subject)) return { result: known(args.subject) };
    if (op === 'getMany' && Array.isArray(args.subjects) && args.subjects.every(known))
      return { result: args.subjects.map(known) };
    return undefined;
  }

  // ---- The verdict ----

  // As the browser's own check words it (`verdictOfFailure`).
  const NO_DATA =
    'The app loaded, then asked for data or tried to write while opening. The check runs without data, so it could not tell whether the app works beyond that point. No error was found in the code that ran before it.';
  let noData = NO_DATA;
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

    return { verdict: 'broken', message, ...at };
  }

  return {
    root,
    fire,
    /** Before the app's module: forgets what loading the store client touched. */
    begin(source, noDataMessage) {
      sourceLines = source.split('\n');
      noData = noDataMessage;
      missed.clear();
      logged.length = 0;
    },
    /** Called by the runtime for every rejection nobody handles (yet). */
    rejection(promise, reason, handled) {
      if (handled) rejections.delete(promise);
      else rejections.set(promise, reason);
    },
    judge: (error, phase) => JSON.stringify(judge(error, phase)),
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
