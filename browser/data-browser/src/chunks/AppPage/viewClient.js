// @wc-ignore-file
/**
 * The data API a view gets, and the only one it should need.
 *
 * Shaped after `Store` and `Resource` from `@tomic/lib` on purpose. An author
 * — usually a model that has read the Atomic docs and nothing about this file
 * — should be able to write `store.getResource(...)`, `resource.set(...)`,
 * `resource.save()` and have it work. The postMessage traffic underneath is a
 * transport, not a second vocabulary to learn.
 *
 * Served to the plugin iframe by `/plugin-ui?format=client`. Plain JS with no
 * build step, for the same reason the plugin itself has none.
 */

let nextId = 0;
/** The host refuses larger `getMany` batches; say so before asking. */
const MAX_GET_MANY = 100;
const PROPERTIES = 'https://atomicdata.dev/properties/';
const pending = new Map();
const collectionPort = globalThis.__atomicCollectionPort;
const collectionListeners = new Set();

collectionPort?.addEventListener('message', event => {
  if (event.data?.type === 'atomic.collection.changed') {
    for (const listener of collectionListeners) listener();
  } else {
    receive(event.data);
  }
});
collectionPort?.start();

/**
 * A private port to the host, when the page shell was handed one (a promise:
 * the port can arrive after this module starts). Without it the window
 * carries the traffic.
 */
const hostPort = globalThis.__atomicHostPort;
/** Everything the host says, whichever way it came. */
const hostListeners = new Set();

function fromHost(data) {
  for (const listener of [...hostListeners]) listener(data);
}

function fromWindow(event) {
  if (event.source === window.parent) fromHost(event.data);
}

window.addEventListener('message', fromWindow);
hostPort?.then(port => {
  // From here on the port is the only way the host reaches this module.
  window.removeEventListener('message', fromWindow);
  port.addEventListener('message', event => fromHost(event.data));
  port.start();
});

function post(message) {
  if (collectionPort) collectionPort.postMessage(message);
  else if (hostPort) return hostPort.then(port => port.postMessage(message));
  else window.parent.postMessage(message, '*');
}

hostListeners.add(data => {
  if (!collectionPort) receive(data);
  // The host has a new version of this app, and wants to know whether it can
  // start over without losing what somebody is typing.
  if (data?.type === 'atomic.view.typing')
    post({ type: 'atomic.view.typing', version: 1, typing: isTyping() });
});

/** The fields somebody typed in. The focus says nothing: it leaves the frame when
 *  they go to the chat to ask for a change. */
let typedIn = [];

window.addEventListener(
  'input',
  event => {
    const field = event.composedPath()[0];
    typedIn = typedIn.filter(each => each.isConnected && each !== field);
    typedIn.push(field);
  },
  true,
);

/** Whether a field holds text that would be lost: an app that has stored it
 *  empties the field or draws a new one. */
const isTyping = () =>
  typedIn.some(field => {
    if (!field.isConnected) return false;
    if (field.isContentEditable) return field.textContent !== '';

    return (
      field.matches(
        'textarea, input:not([type="checkbox"], [type="radio"], [type="range"], [type="color"])',
      ) && field.value !== ''
    );
  });

function receive(message) {
  // The host asks the person something first, who may take their time.
  if (message?.type === 'atomic.view.waiting') {
    clearTimeout(pending.get(message.id)?.timer);

    return;
  }

  if (message?.type !== 'atomic.view.response' || message.version !== 1) return;

  if (!message || message.id === undefined) return;

  const settle = pending.get(message.id);

  if (!settle) return;

  pending.delete(message.id);
  clearTimeout(settle.timer);

  if (message.error) {
    const error = new Error(message.error);

    // A failed `call` names why, in the host ABI's codes.
    if (message.code) {
      error.name = 'HostError';
      error.code = message.code;
    }

    settle.reject(error);
  } else {
    settle.resolve(message.result);
  }
}

/** Requests that wait on the person, so they get no timeout. */
const ASKS_THE_PERSON = new Set([
  'confirm',
  'menu',
  'share',
  'pickResource',
  'pickFile',
  'form',
  'openExternal',
  'fetchPublicDocument',
  'download',
  'proxyConnect',
  'execution',
  // The first one to a table of the person asks whether the app may.
  'create',
  'save',
  'destroy',
  'apply',
  'undo',
  'setMarkdown',
]);

/** A MouseEvent or `{ x, y }`, as a point in this frame. */
function point(at) {
  if (at && typeof at.clientX === 'number')
    return { x: at.clientX, y: at.clientY };

  return at;
}

// ---- Theme: whether the host is light or dark ----

/** The last `colorScheme` the host sent, once one has arrived here. */
let colorScheme;
const themeListeners = new Set();

window.addEventListener('message', event => {
  if (event.source !== window.parent || event.data?.type !== '__atomic_style')
    return;
  const next = event.data.colorScheme;
  if (next !== 'light' && next !== 'dark') return;
  // Compared with what `getTheme()` already said, so the first message after
  // load is not reported as a switch.
  const changed = next !== currentColorScheme();
  colorScheme = next;
  if (changed) for (const listener of themeListeners) listener({ colorScheme });
});

/**
 * The host's scheme. The page shell applies the host's theme before this
 * module runs, so until a message arrives here, read it back from the
 * `color-scheme` the theme stylesheet sets on `:root`.
 */
function currentColorScheme() {
  if (colorScheme) return colorScheme;

  try {
    return getComputedStyle(document.documentElement)
      .colorScheme.split(' ')
      .includes('dark')
      ? 'dark'
      : 'light';
  } catch {
    return 'light';
  }
}

/**
 * Keys this view did not handle go up to the host, so its shortcuts (search,
 * Escape) still work while focus is in here. Only Escape and keys held with
 * Ctrl, Cmd or Alt: plain typing stays in this frame. A view that handles a
 * key itself calls `preventDefault()` and the host never sees it.
 */
window.addEventListener('keydown', event => {
  if (event.defaultPrevented || event.isComposing) return;
  if (
    event.key !== 'Escape' &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey
  )
    return;

  post({
    type: 'atomic.view.key',
    version: 1,
    key: event.key,
    code: event.code,
    ctrlKey: event.ctrlKey,
    metaKey: event.metaKey,
    shiftKey: event.shiftKey,
    altKey: event.altKey,
  });
});

/**
 * Input in here never reaches the host. Tell it now and then that somebody is
 * using this view, so they stay visible to others as present.
 */
const ACTIVE_EVERY_MS = 30_000;
let toldActive = -Infinity;

function tellActive() {
  if (Date.now() - toldActive < ACTIVE_EVERY_MS) return;
  toldActive = Date.now();
  post({ type: 'atomic.view.active', version: 1 });
}

for (const type of ['pointermove', 'pointerdown', 'keydown', 'wheel'])
  window.addEventListener(type, tellActive, { capture: true, passive: true });

/**
 * The sandbox of a frame blocks forms, so a browser never tells the app that
 * one was submitted. This does what comes before that: checks the fields and
 * sends `submit`. Nothing is sent anywhere, with or without `preventDefault()`.
 */
function submitForm(form, submitter = null) {
  if (!form.isConnected) return;
  if (!form.noValidate && !submitter?.formNoValidate && !form.reportValidity())
    return;
  const goesOn = form.dispatchEvent(
    new SubmitEvent('submit', { bubbles: true, cancelable: true, submitter }),
  );
  if (goesOn && form.method === 'dialog')
    form.closest('dialog')?.close(submitter?.value);
}

const SUBMITS =
  'button:not([type="button"], [type="reset"]), input[type="submit"], input[type="image"]';

window.addEventListener('click', event => {
  const button = event.target?.closest?.(SUBMITS);
  if (event.defaultPrevented || !button?.form || button.disabled) return;
  event.preventDefault();
  submitForm(button.form, button);
});

// Enter in a field clicks the submit button, if the form has one.
window.addEventListener('keydown', event => {
  const { form } = event.target ?? {};
  if (
    event.key !== 'Enter' ||
    event.defaultPrevented ||
    event.isComposing ||
    event.target.tagName !== 'INPUT' ||
    !form ||
    [...form.elements].some(each => each.matches(SUBMITS))
  )
    return;
  event.preventDefault();
  submitForm(form);
});

/**
 * Right-click on a row opens the host's resource menu, as it does everywhere
 * else in the app. The contract: a view marks each row with
 * `data-atomic-subject="<subject>"`. `data-kanban-card-subject` is only a
 * fallback for the Kanban view published before that contract; new views
 * must not rely on it, and it goes once Kanban ships `data-atomic-subject`.
 * Text fields keep the browser's menu (paste, spelling), and a view that
 * handles the event itself calls `preventDefault()`. The host opens the menu
 * only right after a user interaction, so `store.collection.openMenu` from
 * anything but a gesture does nothing.
 */
const ROW_SELECTOR = '[data-atomic-subject], [data-kanban-card-subject]';

if (collectionPort) {
  window.addEventListener('contextmenu', event => {
    if (event.defaultPrevented) return;
    const target = event.target;
    if (typeof target?.closest !== 'function') return;
    if (target.closest('input, textarea, [contenteditable="true"]')) return;
    const row = target.closest(ROW_SELECTOR);
    const subject =
      row?.dataset?.atomicSubject ?? row?.dataset?.kanbanCardSubject;
    if (!subject) return;

    event.preventDefault();
    store.collection.openMenu(subject, event).catch(() => undefined);
  });
}

function send(op, payload) {
  if (['get', 'getMany', 'create'].includes(op)) askLanguage();
  const id = ++nextId;

  const answer = new Promise((resolve, refuse) => {
    const reject = error => {
      // Not for the app: a read of our own, also of what was just deleted, or a
      // form that says it itself.
      if (
        !payload?.unasked &&
        !(op === 'get' && error.message.endsWith(' was deleted')) &&
        !(op === 'form' && payload?.check)
      )
        onRefused?.(CALLS[op] ?? `store.${op}`, error.message);
      refuse(error);
    };

    // A host that never answers would otherwise leave the plugin waiting
    // forever. Allow the host's 30s database-leader / websocket recovery to
    // finish before abandoning a cold-start query after a page reload.
    //
    // Not for a question the person answers: they may take as long as they
    // like, and a confirm that rejected while still on screen would be a lie.
    const timer = ASKS_THE_PERSON.has(op)
      ? undefined
      : setTimeout(() => {
          if (pending.delete(id)) {
            reject(new Error(`The host did not answer ${op} in time.`));
          }
        }, 60000);
    pending.set(id, { resolve, reject, timer });

    const failed = error => {
      if (!pending.delete(id)) return;
      clearTimeout(timer);
      reject(notSendable(op, payload) ?? error);
    };

    try {
      post({
        type: 'atomic.view.request',
        version: 1,
        id,
        op,
        args: payload,
      })?.catch(failed);
    } catch (error) {
      failed(error);
    }
  });

  // What anything is called may have changed with it.
  return ASKS_THE_PERSON.has(op)
    ? answer.finally(() => freshTitles.clear())
    : answer;
}

/**
 * Why a request cannot be sent to the host, or undefined: it has a function in
 * it. Mostly a whole resource where its subject is meant. The browser's own
 * message only quotes some code of this file.
 */
function notSendable(op, payload) {
  const find = (value, path, depth) => {
    if (typeof value === 'function') return { path };
    if (typeof value !== 'object' || value === null || depth === 0) return;

    for (const [key, each] of Object.entries(value)) {
      const found = find(
        each,
        `${path}${Array.isArray(value) ? `[${key}]` : `${path && '.'}${key}`}`,
        depth - 1,
      );
      if (found)
        return typeof value.subject === 'string' && !found.of && path
          ? { path, of: value.subject }
          : found;
    }
  };

  const found = find(payload, '', 5);
  if (!found) return;

  return new Error(
    `${CALLS[op] ?? `store.${op}`}: \`${found.path}\` is ${found.of ? 'a whole resource: give its `.subject`' : 'a function, which cannot be sent'}.`,
  );
}

/** What an app calls for these. */
const CALLS = {
  get: 'store.getResource',
  create: 'store.newResource',
  save: 'resource.save',
  destroy: 'resource.destroy',
  form: 'store.ui.form',
  setPreference: 'store.ui.setPreference',
};

/** Hears of every call that was refused. Only in a check, which sets it: an app
 *  that catches the error may show something else as if all went well. */
// oxlint-disable-next-line no-unassigned-vars
let onRefused;

/** The error for a call that never gets to the host. */
function refusal(call, message) {
  onRefused?.(call, message);

  return new Error(message);
}

/**
 * Styles that the app had in `root` and lost there by drawing over them, as
 * `root.innerHTML = '<style>…'` and then `root.innerHTML = '<h1>…'` does. The
 * second is about what is shown, not about how it looks, so they stay, in the
 * head. Until the app has a style in `root` again: then it brings its own each
 * time. One that is taken away by itself is gone: that is on purpose.
 */
function keepStyles(root) {
  let kept = [];

  const stylesIn = nodes =>
    [...nodes].flatMap(node =>
      node.nodeType !== 1
        ? []
        : node.tagName === 'STYLE'
          ? [node]
          : [...node.querySelectorAll('style')],
    );

  const drop = () => {
    for (const style of kept) if (!root.contains(style)) style.remove();
    kept = [];
  };

  new MutationObserver(records => {
    if (root.querySelector('style')) return drop();

    const gone = records
      .filter(
        ({ addedNodes, removedNodes: [only, ...more] }) =>
          addedNodes.length > 0 || more.length > 0 || only?.tagName !== 'STYLE',
      )
      .flatMap(({ removedNodes }) => stylesIn(removedNodes))
      .filter(style => !style.isConnected);
    if (gone.length === 0) return;
    drop();
    // Drawn twice in a row: the same style once.
    kept = [...new Map(gone.map(style => [style.textContent, style])).values()];
    document.head.append(...kept);
  }).observe(root, { childList: true, subtree: true });
}

// The page of a check on the server has no styles to watch.
if (typeof MutationObserver === 'function') {
  const root = globalThis.document?.getElementById('root');
  if (root) keepStyles(root);
}

/** The names of all columns the app asked for, by subject. */
const columnNames = new Map();

/**
 * A column is the subject of its property, a text. Code that expects an object
 * of it (`columns.Score.property`) means that same subject, and would get
 * `undefined` without a word. Only for columns: of any other text it stays that.
 */
// oxlint-disable-next-line no-extend-native
Object.defineProperty(String.prototype, 'property', {
  configurable: true,
  get() {
    return columnNames.has(String(this)) ? String(this) : undefined;
  },
  // As an own value would be: on a text it does nothing.
  set() {},
});

/** What a value of a column can be, by its subject: `{ type, options }`. */
const columnKinds = new Map();
/** The classes whose columns are in those two: what a row of each is called. */
const rowNames = new Map();
/** What everything that was read is called, by subject, for `resource.text`. */
const titles = new Map();
/** Those of which nothing can have changed since they were read. */
const freshTitles = new Set();
/** Resources without a name. Their `title` is what a row of the table is called. */
const unnamed = new WeakSet();
/** The language of the person, once known. Asked before the first resource is,
 *  so the answer is there first. */
let language;
let askedLanguage = false;

function askLanguage() {
  if (askedLanguage) return;
  askedLanguage = true;
  send('environment', {}).then(
    ({ locale }) => {
      language = locale;
    },
    // This host does not say.
    () => undefined,
  );
}

const isSubject = value =>
  typeof value === 'string' &&
  /^(https?:\/\/|atomic:|did:|internal:|local:|\/)/.test(value);

/** The class of the rows of each table that `getData()` gave. */
const rowClasses = new Map();

/** The subject of what may be a whole resource, or a table of `getData()`. */
const subjectOf = value =>
  [value?.table, value?.subject].find(isSubject) ?? value;

/**
 * `value` in the form its column takes, where only one thing can be meant: one
 * subject for a list of them, a list of one for a single subject, and the name
 * of an option for the option. Anything else is for the host to refuse.
 */
function fit(property, value) {
  const { type, options = [] } = columnKinds.get(property) ?? {};

  const optionOf = given => {
    const each = subjectOf(given);
    const called = options.filter(({ title }) => title === each);

    return called.length === 1 ? called[0].subject : each;
  };

  if (type === 'atomicURL') {
    const [one, ...more] = [value].flat().map(optionOf);

    return isSubject(one) && more.length === 0 ? one : value;
  }

  if (type !== 'resourceArray' || !value) return value;
  const list = [value].flat().map(optionOf);

  return list.every(isSubject) ? list : value;
}

const fitAll = propVals =>
  Object.fromEntries(
    Object.entries(propVals ?? {}).map(([property, value]) => [
      property,
      fit(property, value),
    ]),
  );

/** How the code of an app gets to the columns of a class: `{ how, rank,
 *  columns }`. The shortest way has the highest rank. */
const columnsAt = new Map();
/** Columns that were looked up by a name that is not there, by that name. */
const missed = new Map();

/**
 * Columns by name that remember which names they do not have. Looking one up
 * stays `undefined`, as apps ask that way whether a column is there; what is
 * done with that `undefined` next can then say what went wrong. A name that
 * only differs in capitals, spaces or dashes is found (`alike`). In the
 * prototype, so that listing, copying and `in` are those of a plain object.
 */
function rememberMissed(columns, rowClass, alike) {
  const names = new Proxy(
    {},
    {
      get(target, name, receiver) {
        if (typeof name === 'symbol' || name in target)
          return Reflect.get(target, name, receiver);

        const meant = alike.get(bareName(name));
        if (meant) return meant;

        // `await` and `JSON.stringify` look for these.
        if (name !== 'then' && name !== 'toJSON') {
          missed.delete(name);
          missed.set(name, rowClass);
        }

        return undefined;
      },
    },
  );

  return Object.setPrototypeOf(columns, names);
}

const bareName = name => name.toLowerCase().replace(/[\s_-]+/g, '');

/** What the column for the name of a row is called in a table, by language. */
const NAME_COLUMN = ['name', 'naam', 'nombre', 'nom', 'nama'];

/** The columns by their bare name, `undefined` when two could be meant. */
function alikeOf(columns) {
  const alike = new Map();

  for (const { key, name, value } of columns)
    for (const bare of new Set([key, name].map(bareName)))
      alike.set(bare, alike.has(bare) ? undefined : value);

  if (columns.some(({ value }) => value === `${PROPERTIES}name`))
    for (const bare of NAME_COLUMN)
      if (!alike.has(bare)) alike.set(bare, `${PROPERTIES}name`);

  return alike;
}

const inBrackets = how => (how.startsWith('await') ? `(${how})` : how);

/** What was looked up and is not there, the last first, and where it is. */
function missedColumns() {
  return [...missed]
    .reverse()
    .slice(0, 3)
    .map(([name, rowClass]) => {
      const { how, columns } = columnsAt.get(rowClass);
      const known = Object.values(columns).map(each => columnNames.get(each));
      const other = [...columnsAt.values()].find(each =>
        Object.hasOwn(each.columns, name),
      );

      return `There is no column "${name}" in ${how}, which has: ${known.join(', ')}.${other ? ` Another table has it: ${inBrackets(other.how)}[${JSON.stringify(name)}]${other.rank === 1 ? ', with `tables` from store.getData()' : ''}.` : ''}`;
    })
    .join(' ');
}

/** Whether this is a check, which sets it: see `get` of a resource. */
// oxlint-disable-next-line prefer-const
let isCheck = false;

/**
 * What to say when a value is asked or set by something that is not the
 * subject of a property, or undefined. It is mostly `undefined`: a column
 * looked up by a name it does not have.
 */
function notAProperty(property, verb) {
  if (/^(https?:\/\/|atomic:|did:|internal:|\/)/.test(property)) return;
  // As the key of an object it is a text.
  if (String(property) === 'undefined' && missed.size > 0)
    return `"undefined" is not a property. ${missedColumns()}`;
  const names = [...columnNames.values()].join(', ');

  return `"${property}" is not a property: ${verb} a value by the subject of its column. ${names ? `store.getColumns gave: ${names}.` : 'store.getColumns(rowClass) has those by name.'}`;
}

/** `name` is the one column that every row has, so it needs no looking up. */
const meant = property =>
  property === 'name' ? `${PROPERTIES}name` : property;

/** The values to write by property. Refuses what is no property. */
function knownVals(propVals) {
  return Object.fromEntries(
    Object.entries(propVals ?? {}).map(([given, value]) => {
      const property = meant(given);
      const mistake = notAProperty(property, 'set');
      if (mistake) throw refusal('a write', mistake);

      return [property, value];
    }),
  );
}

/**
 * A query for `undefined` finds every row that has the property, and what an
 * app does next may be to delete those. Refused here, as the host may never
 * hear of it: a message in JSON leaves an undefined value out.
 */
function refuseUndefined(call, given, keys = ['property', 'value']) {
  // Anything else is for the host to refuse.
  if (typeof given !== 'object' || given === null) return;

  for (const key of keys)
    if (key in given && given[key] === undefined) {
      const of =
        key === 'value' && given.property
          ? ` (of "${columnNames.get(given.property) ?? given.property}")`
          : '';
      const why =
        key === 'property' && missed.size > 0 ? ` ${missedColumns()}` : '';

      throw refusal(
        call,
        `${call}: \`${key}\`${of} is undefined, which would match everything. The subject of a resource is its \`.subject\`; tables and columns are in store.getData().${why}`,
      );
    }
}

/** The class of the rows of a table, or a mistake in how it was named. */
function rowClassOf(table) {
  const rowClass = rowClasses.get(table);
  if (rowClass) return rowClass;

  return noTable();
}

function noTable() {
  throw refusal(
    'store.getRows',
    'store.getRows takes `{ table, rowClass }`, two subjects, as store.getData() has them: `store.getRows(await store.getData())`, or one of its `tables`.',
  );
}

/** Says so when a list is empty because `table` is a row itself. Only that: a
 *  row can have rows of its own, such as the subtasks of a task. */
async function noteRowAsTable(table, rowClass) {
  const props = await send('get', { subject: table, unasked: true }).then(
    found => found.props,
    () => undefined,
  );
  const parent = props?.[`${PROPERTIES}parent`];
  if (!parent || !props[`${PROPERTIES}isA`]?.includes(rowClass)) return;
  rowClasses.delete(table);
  if (logged.has(table)) return;
  logged.add(table);
  console.error(
    `store.getRows: ${table} is a row, not a table, and there are no rows under it. The table it is in is ${parent}.`,
  );
}

/** For a row that would be empty, next to its buttons. */
function noteNothingDrawn() {
  const message =
    'store.ui.list: `render` returned nothing, so the row shows its name and values. Return what to show: an element, a text or a list of those.';
  if (logged.has(message)) return;
  logged.add(message);
  console.error(message);
}

const isThere = each => each !== undefined && each !== null;

/** What a new resource is. In a table without saying so it is a row of it: as
 *  anything else no list of rows would ever have it. */
function classesOfNew(parent, isA) {
  const classes = [isA ?? []].flat();
  const rowClass = rowClasses.get(parent);

  return classes.length === 0 && rowClass ? [rowClass] : classes;
}

/** A query with the subject of each resource that was given as a whole. */
function plainQuery(query) {
  if (typeof query !== 'object' || query === null) return query;
  const { filters } = query;
  const plain = { ...query };
  if ('value' in query) plain.value = subjectOf(query.value);
  if (Array.isArray(filters)) plain.filters = filters.map(plainQuery);

  return plain;
}

/** Mistakes in reading that were logged. An app may read a column that is not
 *  always there, so those are no error. */
const logged = new Set();

/** Hears of every change that waits for a `save`. Only in a check, which sets
 *  it (`checkClient` in `appCheck.ts`). */
// oxlint-disable-next-line no-unassigned-vars
let onStaged;

/** Hears of every list of rows with buttons. Only in a check as well. */
// oxlint-disable-next-line no-unassigned-vars
let onListed;

/** Shows a form in this frame instead of the host's. Only in a check, which
 *  sets it too: nobody is there to fill in the host's. */
// oxlint-disable-next-line no-unassigned-vars
let drawForm;

/**
 * A resource, buffered locally.
 *
 * `set` stages; `save` sends. Same shape as `@tomic/lib`, and the same reason:
 * a write per keystroke is a commit per keystroke.
 */
function makeResource(subject, propVals, title = subject) {
  const props = { ...propVals };
  titles.set(subject, title);
  freshTitles.add(subject);
  // Set and removed since the last save. `save` sends only these: the rest
  // is what the host already has (re-sending it would also write back
  // whatever the host keeps alongside, and undo a removal). Removals go apart
  // from the values: the host's save only sets, so leaving a property out
  // would keep it.
  const changed = new Set();
  const removed = new Set();
  let destroyed = false;

  const resource = {
    subject,
    title,
    get props() {
      return { ...props };
    },
    get(given) {
      const property = meant(given);
      const mistake = notAProperty(property, 'read');
      // An app in use goes on without a column that someone deleted. In a
      // check it is a mistake that nothing on the screen would show.
      if (mistake && isCheck && property === undefined)
        throw refusal('resource.get', mistake);

      if (mistake && !logged.has(mistake)) {
        logged.add(mistake);
        console.error(mistake);
      }

      return props[property];
    },
    /** The value of a column as a person reads it: the name of an option or of
     *  a linked row, a date or a number in their language. `''` for none. */
    text: property => textOf(resource.get(property), meant(property)),
    set(given, value) {
      const [[property]] = Object.entries(knownVals({ [given]: value }));
      props[property] = fit(property, value);
      changed.add(property);
      removed.delete(property);
      onStaged?.(changed, property, title);

      return this;
    },
    remove(given) {
      const property = meant(given);
      delete props[property];
      changed.delete(property);
      removed.add(property);

      return this;
    },
    getClasses() {
      const isA = props['https://atomicdata.dev/properties/isA'];

      return Array.isArray(isA) ? isA : [];
    },
    hasClasses(...classes) {
      const own = this.getClasses();

      return classes.every(c => own.includes(c));
    },
    async save() {
      if (destroyed) throw new Error('This resource was destroyed.');

      const remove = [...removed];
      const changedVals = Object.fromEntries(
        [...changed].map(property => [property, props[property]]),
      );
      await send('save', {
        subject,
        propVals: changedVals,
        ...(remove.length ? { remove } : {}),
      });
      for (const property of remove) removed.delete(property);

      // Unless it was set again meanwhile: that is still to be saved.
      for (const [property, value] of Object.entries(changedVals))
        if (props[property] === value) changed.delete(property);

      return this;
    },
    async destroy() {
      await send('destroy', { subject });
      destroyed = true;
    },
  };

  // Its name in JSON-AD, which models use too. Without it every row is as
  // `undefined` as the next: the same one, to an app that compares them.
  return Object.defineProperty(resource, '@id', { value: subject });
}

const DATATYPES = 'https://atomicdata.dev/datatypes/';

async function tableOf(rowClass) {
  const data = await send('data', {});

  return [data, ...Object.values(data?.tables ?? {})].find(
    each => each?.table && each.rowClass === rowClass,
  )?.table;
}

/** Reads any number of resources, without the ones that cannot be read. With
 *  `unasked` nobody is asked whether the app may read them. */
async function readMany(subjects, unasked) {
  const batches = [];
  for (let at = 0; at < subjects.length; at += MAX_GET_MANY)
    batches.push(subjects.slice(at, at + MAX_GET_MANY));
  const read = await Promise.all(
    batches.map(async batch => {
      const results = await send('getMany', { subjects: batch, unasked });

      return results.flatMap(({ subject, props, title, error }, index) => {
        if (error !== undefined) return [];
        // The host may write a subject in another way than who links to it.
        titles.set(batch[index], title);

        return [makeResource(subject, props, title)];
      });
    }),
  );

  return read.flat();
}

/** `[{ key, name, value }]` by key, and by the other names a model may use for
 *  it, which are not listed. */
function byName(entries) {
  const found = {};
  /** Undefined when two could be meant. */
  const others = new Map();

  for (const { key, name, value } of entries) {
    found[key] = value;

    for (const other of new Set([
      name,
      name.toLowerCase(),
      key.replaceAll('-', '_'),
      key.replace(/-(.)/g, (_, letter) => letter.toUpperCase()),
    ]))
      others.set(other, others.has(other) ? undefined : value);
  }

  for (const [name, value] of others)
    if (value && !Object.hasOwn(found, name))
      Object.defineProperty(found, name, {
        value,
        writable: true,
        configurable: true,
        enumerable: false,
      });

  return found;
}

/** The property of each column of a class (`store.getColumns`), and the options
 *  of each select column, both by name. */
async function columnsOf(
  cls,
  how = `await store.getColumns("${cls.subject}")`,
  rank = 0,
) {
  const listed = ['requires', 'recommends'].flatMap(
    list => cls.get(`${PROPERTIES}${list}`) ?? [],
  );
  const limits = cls.get(`${PROPERTIES}constraints`) ?? {};
  const columns = (await readMany(listed)).map(property => {
    const { subject } = property;
    const key = String(property.get(`${PROPERTIES}shortname`));

    return {
      key,
      name: property.get(`${PROPERTIES}name`) ?? key,
      value: subject,
      type: String(property.get(`${PROPERTIES}datatype`)).replace(
        DATATYPES,
        '',
      ),
      choice:
        limits[subject]?.enum ?? property.get(`${PROPERTIES}allowsOnly`) ?? [],
    };
  });
  await readMany(
    [...new Set(columns.flatMap(each => each.choice))].filter(isSubject),
    true,
  );

  for (const each of columns) {
    each.options = each.choice
      // A text column can have a few texts to choose from, which say it all.
      .filter(option => !isSubject(option) || titles.has(option))
      .map(option => ({
        subject: option,
        title: titles.get(option) ?? option,
      }));
    columnNames.set(each.value, each.name);
    columnKinds.set(each.value, { type: each.type, options: each.options });
  }

  rowNames.set(cls.subject, cls.title);
  const found = rememberMissed(byName(columns), cls.subject, alikeOf(columns));
  if (!(columnsAt.get(cls.subject)?.rank > rank))
    columnsAt.set(cls.subject, { how, rank, columns: found });

  return {
    columns: found,
    options: byName(
      columns
        .filter(each => each.options.length > 0)
        .map(each => ({ ...each, value: each.options })),
    ),
  };
}

/** Nobody asked for this class, so not finding it says nothing (a check would
 *  hold back its verdict). */
async function unaskedClass(rowClass) {
  const { subject, props, title } = await send('get', {
    subject: rowClass,
    unasked: true,
  });

  return makeResource(subject, props, title);
}

const learning = new Map();

/** Learns the columns of these classes, each once. */
const learn = classes =>
  Promise.all(
    classes
      // What every drive has is no table of somebody.
      .filter(each => isSubject(each) && !/^https:\/\/atomicdata\./.test(each))
      .map(each => {
        if (rowNames.has(each)) return;
        if (!learning.has(each))
          learning.set(
            each,
            unaskedClass(each)
              .then(columnsOf)
              .catch(() => undefined)
              .finally(() => learning.delete(each)),
          );

        return learning.get(each);
      }),
  );

/**
 * Reads what `text` needs of these resources, so that it can answer at once:
 * the kind of each column, and what they link to is called. The person is asked
 * whether the app may read that for the columns in `asksFor` alone.
 */
async function readable(resources, asksFor = []) {
  await learn([...new Set(resources.flatMap(each => each.getClasses()))]);

  for (const each of resources) {
    const rowName = rowNames.get(each.getClasses().find(c => rowNames.has(c)));
    if (each.title !== each.subject || rowName === undefined) continue;
    unnamed.add(each);
    each.title = rowName;
    titles.set(each.subject, rowName);
  }

  const wanted = { asked: new Set(), unasked: new Set() };

  for (const each of resources)
    for (const [property, value] of Object.entries(each.props))
      if (isLink(property))
        for (const linked of [value].flat())
          if (isSubject(linked) && !freshTitles.has(linked))
            wanted[asksFor.includes(property) ? 'asked' : 'unasked'].add(
              linked,
            );

  await Promise.all([
    readMany([...wanted.asked]),
    readMany(
      [...wanted.unasked].filter(each => !wanted.asked.has(each)),
      true,
    ),
  ]).catch(() => undefined);

  return resources;
}

const isLink = property =>
  /^(atomicURL|resourceArray)$/.test(columnKinds.get(property)?.type);

/** A table as `getData()` gives it, with its columns and options. */
async function withColumns(each, how, rank) {
  const { rowClass } = each;
  if (!rowClass) return { ...each, columns: {}, options: {} };
  rowClasses.set(each.table, rowClass);

  try {
    return {
      ...each,
      ...(await columnsOf(await unaskedClass(rowClass), how, rank)),
    };
  } catch {
    return Object.defineProperty({ ...each, options: {} }, 'columns', {
      enumerable: true,
      get() {
        // Now it does: this answers as `getColumns` does.
        store.getColumns(rowClass).catch(() => undefined);

        return {};
      },
    });
  }
}

/** What the list says, in the languages of the host. `$` is a row, or what a
 *  row is called. */
const LIST_TEXTS = {
  en: ['Add $', 'Edit $', 'Delete $', 'Nothing here yet.', 'Yes', 'No'],
  nl: ['$ toevoegen', '$ wijzigen', '$ verwijderen', 'Nog niets.', 'Ja', 'Nee'],
  de: [
    '$ hinzufügen',
    '$ bearbeiten',
    '$ löschen',
    'Noch nichts.',
    'Ja',
    'Nein',
  ],
  es: ['Añadir $', 'Editar $', 'Eliminar $', 'Nada todavía.', 'Sí', 'No'],
  fr: [
    'Ajouter $',
    'Modifier $',
    'Supprimer $',
    'Rien pour le moment.',
    'Oui',
    'Non',
  ],
  id: ['Tambah $', 'Ubah $', 'Hapus $', 'Belum ada apa-apa.', 'Ya', 'Tidak'],
};
const PENCIL = 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z';
const BIN = 'M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v5M14 11v5';

const listTexts = () => LIST_TEXTS[language?.slice(0, 2)] ?? LIST_TEXTS.en;

/** The list that is in an element now: a new one there takes its place. */
const lists = new WeakMap();

function element(tag, className, ...children) {
  const made = document.createElement(tag);
  if (className) made.className = className;
  made.append(...children);

  return made;
}

/**
 * The rows of a table, with buttons to add, edit and delete one through the
 * host's form, that keeps itself up to date.
 *
 * `root` is where it goes. All else can be left out: `table` and `rowClass`
 * (the app's own table), `propVals` (only the rows that have these values,
 * which a new one gets too), `filter(row)`, `sort(a, b)`, `render(row)` for an
 * element or text in the place of the row's name and values, `title`, `add:
 * false` for rows that the app makes itself, and `onChange(rows)` after each
 * time it was drawn. Resolves to `{ refresh }`, once it is drawn.
 *
 * `onChange` is called before it resolves, for an app that goes on with those
 * rows, and again right after, for one whose own start puts an empty screen
 * over them, or that uses in it what this resolves to.
 */
async function showRows({
  root,
  table,
  rowClass,
  propVals = {},
  filter = () => true,
  sort,
  render,
  title,
  add = true,
  onChange,
} = {}) {
  if (!(root instanceof Element))
    throw new Error('store.ui.list needs `root`, the element to draw it in.');
  propVals = knownVals(propVals);
  for (const [property, value] of Object.entries(propVals))
    refuseUndefined('store.ui.list', { property, value });
  if (!table) ({ table, rowClass } = await store.getData());
  const shownTable = await store.getResource(table);
  rowClass ??= shownTable.get(`${PROPERTIES}classtype`);
  const [{ title: rowName }, { locale }] = await Promise.all([
    store.getResource(rowClass),
    store.ui.environment(),
  ]);
  language ??= locale;
  const columns = await shownColumns(rowClass, Object.keys(propVals));
  const links = columns
    .map(({ subject }) => subject)
    .filter(subject => isLink(subject));
  const nameOf = row => (row.title === row.subject ? rowName : row.title);
  const texts = listTexts();
  const firstDate = columns.find(({ type }) => /^(date|timestamp)$/.test(type));

  /** The English label goes along for who tries the app (`checkDriver.js`). */
  const label = (button, text, name) => {
    button.type = 'button';
    button.dataset.label = LIST_TEXTS.en[text].replace('$', name);

    return texts[text].replace('$', name);
  };

  const box = element('section', 'atomic-ui atomic-list');
  const head = element('header');
  const rows = element('ul');
  const empty = element('p', '', texts[3]);
  const heading = title ?? shownTable.title;
  if (heading) head.append(element('h2', '', heading));

  if (add) {
    const button = element('button', 'atomic-button');
    button.textContent = label(button, 0, rowName);

    button.onclick = async () => {
      if (await store.ui.form({ class: rowClass, parent: table, propVals }))
        await refresh();
    };

    head.append(button);
  }

  if (head.childNodes.length > 0) box.append(head);
  box.append(rows, empty);

  const iconButton = (text, row, path, onclick) => {
    const button = element('button', 'atomic-list-icon');
    const name = label(button, text, nameOf(row));
    button.setAttribute('aria-label', name);
    button.title = name;
    button.innerHTML = `<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;
    button.onclick = onclick;

    return button;
  };

  const drawRow = async row => {
    const drawn = render ? [await render(row)].flat(2) : [];
    const isEmpty = drawn.every(each => each === undefined || each === null);
    if (render && isEmpty) noteNothingDrawn();
    const content = isEmpty ? nameAndValues(row, columns) : drawn;
    const item = element(
      'li',
      '',
      element('div', 'atomic-list-row', ...content.filter(isThere)),
      iconButton(1, row, PENCIL, async () => {
        if (await store.ui.form({ subject: row.subject })) await refresh();
      }),
      iconButton(2, row, BIN, async () => {
        const sure = await store.ui.confirm({
          title: `${texts[2].replace('$', nameOf(row))}?`,
          danger: true,
        });
        if (!sure) return;
        await row.destroy();
        await refresh();
      }),
    );
    item.dataset.atomicSubject = row.subject;

    return item;
  };

  const inOrder =
    sort ??
    (firstDate
      ? (a, b) =>
          compare(b.get(firstDate.subject), a.get(firstDate.subject)) ||
          compare(a.title, b.title)
      : (a, b) => compare(a.title, b.title));
  const wanted = Object.entries(fitAll(propVals));

  const draw = async () => {
    const shown = (await store.getRows({ table, rowClass }))
      .filter(row =>
        wanted.every(([property, value]) => holds(row.get(property), value)),
      )
      .filter(filter)
      .sort(inOrder);
    // It shows what these link to, so there the person is asked.
    if (!render) await readable(shown, links);
    const items = await Promise.all(shown.map(drawRow));
    const focused = rows.contains(document.activeElement)
      ? document.activeElement.getAttribute('aria-label')
      : null;
    rows.replaceChildren(...items);
    empty.hidden = items.length > 0;
    if (focused !== null)
      [...rows.querySelectorAll('[aria-label]')]
        .find(each => each.getAttribute('aria-label') === focused)
        ?.focus();
    follow([
      ...new Set([
        table,
        ...shown.map(row => row.subject),
        // Their names are in the list too.
        ...shown.flatMap(row =>
          links.flatMap(subject => row.get(subject) ?? []),
        ),
      ]),
    ]);
    drawn = shown;
    if (isOpen) await onChange?.(shown);
  };

  let drawn;
  let isOpen = false;
  let drawing;
  let again = false;

  /** One at a time, and once more for what changed meanwhile. */
  const refresh = () => {
    if (drawing) again = true;
    else
      drawing = (async () => {
        try {
          do {
            again = false;
            await draw();
          } while (again);
        } finally {
          drawing = undefined;
        }
      })();

    return drawing;
  };

  const followed = new Map();

  /** Hears of changes made elsewhere: to the table, and to each shown row. */
  const follow = subjects => {
    for (const [subject, stop] of followed)
      if (!subjects.includes(subject)) {
        stop();
        followed.delete(subject);
      }

    for (const subject of subjects)
      if (!followed.has(subject)) followed.set(subject, onChanged(subject));
  };

  const onChanged = subject =>
    store.subscribe(subject, () => {
      // The app went to another screen.
      if (box.isConnected) void refresh();
      else follow([]);
    });

  lists.get(root)?.remove();
  lists.set(root, box);
  root.append(box);
  onListed?.({ table, add });
  await refresh();
  isOpen = true;
  const first = drawn;

  if (onChange) {
    try {
      await onChange(first);
    } catch {
      // It may use what this has yet to resolve to. Otherwise it fails again.
    }

    setTimeout(() => {
      // Unless it was drawn again since, and told so.
      if (drawn === first && box.isConnected) void onChange(first);
    });
  }

  return { refresh };
}

const compare = (a, b) => {
  if (a === b) return 0;
  if (a === undefined) return 1;
  if (b === undefined) return -1;

  return typeof a === 'string'
    ? a.localeCompare(b, undefined, { numeric: true })
    : a - b;
};

/** Whether a row has a value, or each of a list of them. */
const holds = (own, value) =>
  [value].flat().every(each => [own ?? []].flat().includes(each));

/** The columns of a row but for its name, and those that are the same in each
 *  row of the list. */
async function shownColumns(rowClass, without) {
  return Object.values(await store.getColumns(rowClass))
    .filter(
      subject => subject !== `${PROPERTIES}name` && !without.includes(subject),
    )
    .map(subject => ({
      subject,
      name: columnNames.get(subject),
      type: columnKinds.get(subject).type,
    }));
}

function nameAndValues(row, columns) {
  const values = element('dl', 'atomic-list-values');

  for (const { subject, name } of columns) {
    const text = row.text(subject);
    if (text !== '')
      values.append(
        element(
          'div',
          '',
          element('dt', '', `${name}: `),
          element('dd', '', text),
        ),
      );
  }

  const hasNoName = unnamed.has(row) || row.title === row.subject;

  return [
    // A row without a name has its values.
    ...(hasNoName && values.childNodes.length > 0
      ? []
      : [element('strong', '', hasNoName ? '…' : row.title)]),
    ...(values.childNodes.length > 0 ? [values] : []),
  ];
}

/** A value as a person reads it. What it links to was read before, by
 *  `readable`. */
function textOf(value, property) {
  const { type } = columnKinds.get(property) ?? {};
  if (value === undefined || value === null || value === '') return '';
  if (typeof value === 'boolean') return listTexts()[value ? 4 : 5];
  if (typeof value === 'number' && type !== 'timestamp')
    return value.toLocaleString(language);

  if (type === 'timestamp' || type === 'date')
    return new Date(value).toLocaleString(language, {
      dateStyle: 'medium',
      // A day is the same one everywhere.
      ...(type === 'date' ? { timeZone: 'UTC' } : { timeStyle: 'short' }),
    });

  if (isLink(property) || titles.has(value) || titles.has(value[0]))
    return [value]
      .flat()
      .map(subject => titleOf(subject, property))
      .filter(Boolean)
      .join(', ');

  return typeof value === 'string' ? value : JSON.stringify(value);
}

function titleOf(subject, property) {
  const title = titles.get(subject);

  if (title === undefined && !logged.has(property)) {
    logged.add(property);
    console.error(
      `text: what "${columnNames.get(property) ?? property}" links to is not read, so it has no name here. The app may have to ask for it: await store.getMany([subjects]).`,
    );
  }

  // Never a subject: that says nothing to a person.
  return title === subject ? '…' : (title ?? '');
}

export const store = {
  files: {
    upload: file => send('uploadFile', { file }),
    read: file => send('readFile', { subject: subjectOf(file) }),
    /**
     * Downloads a public https URL into a new File under `parent` (the app
     * when left out). The drive's node fetches it; resolves to `{ subject }`.
     */
    importFromUrl: ({ url, parent, filename, mimeType }) =>
      send('importFile', { url, parent, filename, mimeType }),
  },

  /** The rich-text body of a document, as Markdown. */
  documents: {
    getMarkdown: subject => send('getMarkdown', { subject }),
    /** `{ markdown, version }`: the version is `setMarkdown`'s `ifVersion`. */
    read: subject => send('readMarkdown', { subject }),
    /**
     * Replaces the whole body. With `ifVersion` it is refused (code
     * `conflict`) when the body changed since that version was read.
     */
    setMarkdown: async (subject, markdown, { ifVersion } = {}) => {
      await send('setMarkdown', { subject, markdown, ifVersion });
    },
  },

  /** The active table and saved view, as scoped by the host. */
  collection: {
    snapshot: () => send('collection', { action: 'snapshot' }),
    related: (alias, subject, { cursor, limit } = {}) =>
      send('collection', { action: 'related', alias, subject, cursor, limit }),
    relatedSummary: (alias, subjects) =>
      send('collection', { action: 'relatedSummary', alias, subjects }),
    sort: property => send('collection', { action: 'sort', property }),
    setConfig: config => send('collection', { action: 'setConfig', config }),
    timerAction: params => send('collection', { action: 'timer', params }),
    timerGrid: (command, params = {}) =>
      send('collection', { action: 'timerGrid', command, params }),
    dashboard: (command, params = {}) =>
      send('collection', { action: 'dashboard', command, params }),
    subscribe(listener) {
      collectionListeners.add(listener);

      return () => collectionListeners.delete(listener);
    },
    create: props => send('collection', { action: 'create', props }),
    patch: (subject, props) =>
      send('collection', { action: 'patch', subject, props }),
    open: subject => send('collection', { action: 'open', subject }),
    navigate: subject => send('collection', { action: 'navigate', subject }),
    /** The host's resource menu for a row, at a MouseEvent or `{ x, y }`. */
    openMenu: (subject, at) =>
      send('collection', { action: 'menu', subject, ...point(at) }),
    setDefault: (property, value) =>
      send('collection', { action: 'setDefault', property, value }),
    /** Publish hover or drag on a visible row. Pass null to clear it. */
    setPresence: (subject, dragging = false) =>
      send('collection', { action: 'setPresence', subject, dragging }),
  },

  /** The app this view belongs to. Its own data lives under here. */
  async getApp() {
    return send('app', {});
  },

  /**
   * The table this app's rows live in, and the class they are.
   *
   * A table rather than a folder, so the same rows are sortable, filterable
   * and editable outside the app without the app implementing any of that.
   * Create rows with this as their parent and class and they show up in both.
   *
   * On a table tab, `view` is the saved View that tab is, so two tabs of the
   * same app can keep different settings.
   */
  /**
   * The table of this app, `{ table, rowClass, columns, options, tables }`: `columns`
   * as `getColumns` gives them, and in `tables` the same for each of its
   * tables, by name. An app that found no `columns` here once broke as soon as
   * there was a row to show. `options` has those of each select column, under
   * the names of `columns`: `[{ subject, title }]`.
   */
  async getData() {
    const data = await send('data', {});
    if (!data?.table) return data;

    const [own, tables] = await Promise.all([
      withColumns(data, 'columns', 2),
      Promise.all(
        Object.entries(data.tables ?? {}).map(async ([key, each]) => [
          key,
          await withColumns(each, `tables[${JSON.stringify(key)}].columns`, 1),
        ]),
      ),
    ]);

    if (data.tables) own.tables = Object.fromEntries(tables);

    return own;
  },

  async getResource(of) {
    const { props, title, ...result } = await send('get', {
      subject: subjectOf(of),
    });
    const [resource] = await readable([
      makeResource(result.subject, props, title),
    ]);

    return resource;
  },

  /**
   * Subjects of a collection, like `CollectionBuilder` builds: `property` and
   * `value`, more `filters` (`[{ property, value }]`, at most 10), `sortBy`,
   * `sortDesc`. Every member (at most 500), or one `page` of `pageSize`.
   */
  async query(args) {
    for (const each of [args, ...[args?.filters ?? []].flat()])
      refuseUndefined('store.query', each);

    args = plainQuery(args);
    const { page, pageSize } = args ?? {};
    if (!Number.isInteger(pageSize) || pageSize <= MAX_GET_MANY)
      return send('query', { ...args });
    // Without a page it gives every member, whatever the size of a page is.
    if (page === undefined)
      return send('query', { ...args, pageSize: undefined });
    if (!(Number.isInteger(page) && page >= 0))
      return send('query', { ...args, pageSize: MAX_GET_MANY });

    // The host gives at most 100 at a time.
    const from = page * pageSize;
    const first = Math.floor(from / MAX_GET_MANY);
    const found = [];

    for (let nth = first; nth * MAX_GET_MANY < from + pageSize; nth++) {
      const some = await send('query', {
        ...args,
        page: nth,
        pageSize: MAX_GET_MANY,
      });
      found.push(...some);
      if (some.length < MAX_GET_MANY) break;
    }

    return found.slice(
      from - first * MAX_GET_MANY,
      from - first * MAX_GET_MANY + pageSize,
    );
  },

  /** Full-text search: subjects, optionally of class `isA` (one or a list) or
   *  under `parents`. */
  async search(text, options = {}) {
    const { isA, parents, limit } = options;

    return send('search', { text, isA, parents, limit });
  },

  /** `{ subject, agent }`: what this view shows, and who is looking. */
  async getContext() {
    return send('context', {});
  },

  /**
   * Reads up to 100 resources in one round trip, with the same rights as
   * `getResource` and seeing this person's own writes the same way.
   * Resolves to an array in the order asked: a resource for each one that
   * could be read, and `{ subject, error }` in the place of one that could
   * not, so one missing row does not fail the rest. More than 100 is
   * refused; ask in batches.
   */
  async getMany(subjects) {
    const list = Array.from(subjects ?? []);

    if (list.length > MAX_GET_MANY) {
      throw refusal(
        'store.getMany',
        `getMany reads at most ${MAX_GET_MANY} subjects at a time; ask in batches`,
      );
    }

    if (list.length === 0) return [];

    const results = await send('getMany', { subjects: list });
    const entries = results.map(({ subject, props, title, error }) =>
      error === undefined
        ? makeResource(subject, props, title)
        : { subject, error },
    );
    await readable(entries.filter(entry => entry.error === undefined));

    return entries;
  },

  /**
   * The columns of a table by their key (the property's shortname), as
   * property subjects: `row.get((await store.getColumns(rowClass)).rate)`.
   * The name a column shows works too (`columns['Hourly rate']`), but is not
   * listed: going over the columns gives each of them once.
   * A host from before app manifests (`app.json`) makes one table without the
   * columns of a published app, so check there that a key is there.
   */
  async getColumns(rowClass) {
    return (await columnsOf(await store.getResource(rowClass))).columns;
  },

  /** Every row of a table, given as `getData()` names it, without its views. */
  async getRows(of) {
    refuseUndefined('store.getRows', of, ['table', 'rowClass']);
    const givenClass = subjectOf(of?.rowClass);
    const table =
      givenClass && !of.table
        ? ((await tableOf(givenClass)) ?? noTable())
        : subjectOf(of?.table ?? of);
    const rowClass = givenClass ?? rowClassOf(table);
    const isNew = !rowClasses.has(table);
    if (isNew) rowClasses.set(table, rowClass);
    const rows = [];

    // In pages: a query without one stops at 500.
    for (let page = 0; ; page++) {
      const subjects = await store.query({
        property: `${PROPERTIES}parent`,
        value: table,
        filters: [{ property: `${PROPERTIES}isA`, value: rowClass }],
        page,
        pageSize: MAX_GET_MANY,
      });
      // One that was just deleted cannot be read anymore.
      rows.push(...(await readMany(subjects)));
      if (subjects.length < MAX_GET_MANY) break;
    }

    if (isNew && rows.length === 0) await noteRowAsTable(table, rowClass);

    return readable(rows.filter(row => row.hasClasses(rowClass)));
  },

  /**
   * Creates a resource. `parent` defaults to the app, which is the one place
   * a view may always write. Without `isA`, what is made in a table of
   * `getData()` is a row of it: it gets the class of those.
   */
  async newResource({ parent: given, isA: classes, propVals = {} } = {}) {
    propVals = knownVals(propVals);
    const parent = subjectOf(given);
    const isA = classesOfNew(parent, classes);
    await learn(isA);
    const { subject, props, title } = await send('create', {
      parent,
      isA,
      propVals: fitAll(propVals),
    });
    const [resource] = await readable([makeResource(subject, props, title)]);

    return resource;
  },

  /**
   * Several writes as one change: `[{ op: 'create', localId, parent, isA, set },
   * { op: 'set', subject, set }, { op: 'remove', subject, properties },
   * { op: 'destroy', subject }]`, the format a plugin's `run()` returns. Refer
   * to something created in the same call as `local:<localId>`. All of it is
   * checked before anything is written, and a failed write rolls back the
   * ones before it. Resolves to `{ subjects }`, the new subjects by `localId`.
   */
  async apply(intents) {
    if (!Array.isArray(intents)) return send('apply', { intents });
    intents = intents.map((given, nth) => {
      const intent = {
        ...given,
        ...(given?.set ? { set: knownVals(given.set) } : {}),
        ...(Array.isArray(given?.properties)
          ? { properties: given.properties.map(meant) }
          : {}),
      };
      if (intent?.op !== 'create') return intent;
      const parent = subjectOf(intent.parent);

      return {
        ...intent,
        // The host wants one. An app only needs it to refer to.
        localId: intent.localId ?? `unnamed-${nth}`,
        parent,
        isA: classesOfNew(parent, intent.isA),
      };
    });
    await learn([...new Set(intents.flatMap(intent => intent?.isA ?? []))]);

    return send('apply', {
      intents: intents.map(intent =>
        intent?.set ? { ...intent, set: fitAll(intent.set) } : intent,
      ),
    });
  },

  /**
   * Calls a function another app in this drive exports, as the signed-in
   * person: `store.callExport('atomic:example/counter@1', 'increment', { ... })`.
   * Resolves to the result; rejects with an error whose `code` is the host's
   * (`not-found`, `forbidden`, `invalid-argument`, ...).
   */
  async callExport(iface, fn, args = {}) {
    return send('call', { interface: iface, function: fn, args });
  },

  /** Reverts this view's latest `apply`. False when there is nothing to undo. */
  async undo() {
    return send('undo', {});
  },

  /**
   * Calls back with the fresh resource whenever `subject` changes, until the
   * returned function runs.
   *
   * Writing from inside the handler can feed itself: adding a child counts as
   * a change to its parent, so a view that subscribes to its app and writes
   * into it on every notification will keep going. Guard on what actually
   * changed, or write somewhere you are not watching.
   */
  subscribe(of, handler) {
    const subject = subjectOf(of);

    const listener = data => {
      if (
        data?.type === 'atomic.view.change' &&
        data.version === 1 &&
        data.subject === subject
      ) {
        freshTitles.clear();
        // Apps written before the resource was passed along ignore it; a
        // failed read (the subject was just destroyed) still notifies them.
        store.getResource(subject).then(handler, () => handler());
      }
    };

    hostListeners.add(listener);
    void send('subscribe', { subject });

    return () => {
      hostListeners.delete(listener);
      void send('unsubscribe', { subject });
    };
  },

  /**
   * The host's theme, as far as an app needs to branch on it:
   * `{ colorScheme: 'light' | 'dark' }`, from the host's actual setting.
   * Colours themselves are CSS variables on `:root` (`--t-color-bg`,
   * `--t-color-text`, `--t-color-main`, `--t-color-alert`,
   * `--t-color-warning`, `--t-color-success`, ...).
   */
  getTheme() {
    return { colorScheme: currentColorScheme() };
  },

  /**
   * Calls back with `{ colorScheme }` when the person switches the host
   * between light and dark, until the returned function runs.
   */
  onThemeChange(handler) {
    themeListeners.add(handler);

    return () => themeListeners.delete(handler);
  },

  /**
   * The integration proxy (ontola/atomic-plugins#54).
   *
   * This frame calls the proxy itself, but never holds a credential that
   * works anywhere else. It makes its own Ed25519 key, in memory and
   * non-extractable, when it first needs one. The host page, which holds the
   * user's key, checks that the connection is delegated to this app and signs
   * a capability bound to this frame's key, valid for minutes. Each request
   * then carries the capability and is signed with the frame's key (a version
   * 2 request signature: method, full URL, timestamp and body hash), so a
   * copied capability is useless outside this frame.
   */
  /**
   * Host UI. The page around this frame draws these with its own components,
   * so they look like the rest of Atomic and can reach past this frame's
   * edges. Each names this app to the person, so it is clear who is asking.
   */
  ui: {
    /** Asks a yes/no question in a host dialog. Resolves to true or false. */
    async confirm({ title, body, confirmLabel, danger = false }) {
      return send('confirm', { title, body, confirmLabel, danger });
    },

    /** A short notice in the host's corner. `kind`: success, error or info. */
    async toast(text, { kind = 'info' } = {}) {
      return send('toast', { text, kind });
    },

    /**
     * A menu at `at`, a point in this frame such as the MouseEvent of a
     * right-click. `items` are `{ id, label, disabled }` or 'divider'.
     * Resolves to the chosen item's id, or null when dismissed.
     */
    async menu({ at, items }) {
      return send('menu', { at: point(at), items });
    },

    /**
     * Atomic's own menu for a resource (open, share, delete, and whatever
     * the host adds later), at `at`.
     */
    async resourceMenu(subject, { at }) {
      return send('resourceMenu', { subject, at: point(at) });
    },

    /** Atomic's share dialog for `subject`. Resolves once it is closed. */
    async share(subject) {
      return send('share', { subject });
    },

    /** Ask the host to confirm opening an HTTP(S) link in another tab. */
    async openExternal(url) {
      return send('openExternal', { url });
    },

    async fetchPublicDocument(url) {
      return send('fetchPublicDocument', { url });
    },

    async download(blob, name) {
      await send('download', { blob, name });
    },

    /** The installed app's host URL, with allowlisted launch inputs. */
    async getAppLaunchInfo() {
      return send('getAppLaunchInfo', {});
    },

    async replaceAppRoute({ note }) {
      await send('replaceAppRoute', { note });
    },

    /** Preferences stored on this browser for this app and account. */
    async getPreferences() {
      return send('getPreferences', {});
    },

    /** Save one browser preference (JSON), or remove it with null. */
    async setPreference(key, value) {
      await send('setPreference', { key, value });
    },

    /** Opens `subject` in the host, leaving this view. */
    async openResource(subject) {
      return send('openResource', { subject });
    },

    /**
     * Lets the person search for a resource, optionally of class `isA`.
     * Resolves to its subject, or null when cancelled.
     */
    async pickResource({ isA, title } = {}) {
      return send('pickResource', { isA, title });
    },

    /**
     * Lets the person choose a file in the drive or upload one from their
     * device; an upload is stored under this app. `accept` is a list of MIME
     * types. Resolves to the file's subject, or null when cancelled.
     */
    async pickFile({ accept } = {}) {
      return send('pickFile', { accept });
    },

    /**
     * Atomic's own form for a row: a field for each column, with its editors
     * and validation. For a new one of `class`, prefilled from `propVals`, or
     * to change `subject`. The person saves it. A new one goes under `parent`,
     * by default the table of this app that has such rows. Resolves to the
     * subject, or null when cancelled.
     */
    async form({ subject, class: classSubject, parent, propVals } = {}) {
      if (propVals) await learn([classSubject]);
      const args = subject
        ? { subject }
        : {
            class: classSubject,
            parent: parent ?? (await tableOf(classSubject)),
            propVals: propVals && fitAll(propVals),
          };

      return drawForm ? drawForm(args) : send('form', args);
    },

    /** The rows of a table, with add, edit and delete. See `showRows` above. */
    list: options => showRows(options),

    /** `{ locale, placement }`: the person's language, and 'page' or 'tab'. */
    async environment() {
      return send('environment', {});
    },
  },

  /**
   * Background work: this module's `run(ctx)` export, called on the drive's
   * node with nobody's tab open (the package declares `background` in its
   * `plugin.json`). For one resource, `target`: by default the resource or
   * table this view is the page of.
   *
   * - `'state'`: `{ declared?, enabled, running, queued, foreground,
   *   lastStartedAt?, lastSucceededAt?, lastError?, nextRunAt?, paused?,
   *   result?, externalWrites, intervalSeconds? }`.
   * - `'enable'`: asks the person, in the host's own UI, whether this plugin
   *   may work unattended as them. `platform` (and `connectionId`) names the
   *   integration-proxy connection to hand over, if the work needs one.
   *   Resolves to the state; `enabled` stays false if they said no.
   * - `'disable'`, `'start'` (run now; `request` is handed to the run as
   *   `ctx.request`), `'cancel'` (do not continue after the current slice).
   * - `'claim'` before running the same work in this frame, and `'release'`
   *   after: `{ claimed }` is false while a background slice or another open view runs, and
   *   no slice starts while the claim lasts (`ttlMs`, at most ten minutes).
   */
  async execution(action, args = {}) {
    return send('execution', {
      action,
      subject: args.target,
      platform: args.platform,
      connectionId: args.connectionId,
      args: args.request,
      ttlMs: args.ttlMs,
    });
  },

  proxy: {
    /**
     * One provider call. `path` is the provider path (after the proxy's
     * `/proxy/<connection>/<platform>` prefix); `body`, when given, is JSON
     * text. Resolves to `{ status, headers, body }`, `body` parsed as JSON
     * when it is JSON.
     */
    async request({
      platform,
      connectionId,
      path,
      method = 'GET',
      query,
      body,
      ifMatch,
    }) {
      return proxyRequest({
        platform,
        connectionId,
        path,
        method,
        query,
        body,
        ifMatch,
      });
    },

    /** Connections for `platform` delegated to this app: `[{ connectionId, platform }]`. */
    async connections({ platform }) {
      return send('proxyConnections', { platform });
    },

    /**
     * Asks the person, in the host's own UI, to connect `platform` for this
     * app. If they pick a connection they already have, resolves to
     * `{ status: 'connected', connectionId, platform }`; if they connect a new
     * one, the page goes to the proxy and back, reloading this view, so the
     * promise does not settle; if they cancel, `{ status: 'cancelled' }`.
     */
    async connect({ platform }) {
      return send('proxyConnect', { platform });
    },

    /**
     * The integration proxy in use and the services it offers:
     * `{ origin, platforms: [{ id, name, description?, icon? }] }`.
     * Needs no connection.
     */
    async platforms() {
      return send('proxyPlatforms', {});
    },

    /**
     * The public OpenAPI document the integration proxy serves for
     * `platform`: `{ text, selection? }`, both as text (YAML, and JSON for
     * the optional query selection). Needs no connection.
     */
    async document({ platform }) {
      return send('proxyDocument', { platform });
    },
  },
};

// ---- Integration proxy: frame key, capabilities, signed requests ----

const PROXY_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const PROXY_HEADERS = ['link', 'retry-after', 'etag', 'content-type'];
/** Mint a new capability this long before the current one expires. */
const CAPABILITY_MARGIN_MS = 60_000;

let frameKey;
const capabilities = new Map();

const b64url = bytes =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');

const hex = bytes =>
  Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join(
    '',
  );

/**
 * This frame's key: made once, kept only in this frame's memory, and never
 * exportable. Where WebCrypto has no Ed25519 (older Safari and Android
 * WebViews, atomic-server#1688) this fails with a clear message instead of
 * falling back to a key script could read.
 */
function getFrameKey() {
  frameKey ??= (async () => {
    if (!globalThis.crypto?.subtle) {
      throw new Error(
        'This browser has no WebCrypto here, so this view cannot sign integration requests.',
      );
    }

    let pair;

    try {
      pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, false, [
        'sign',
        'verify',
      ]);
    } catch (e) {
      throw new Error(
        `This browser cannot make an Ed25519 key (WebCrypto Ed25519 is missing, see atomic-server#1688), so this view cannot reach integrations: ${e?.message ?? e}`,
      );
    }

    const publicKey = b64url(
      await crypto.subtle.exportKey('raw', pair.publicKey),
    );

    return {
      privateKey: pair.privateKey,
      publicKey,
      agent: `atomic:agent:${publicKey}`,
    };
  })();
  frameKey.catch(() => {
    frameKey = undefined;
  });

  return frameKey;
}

async function capabilityFor(platform, connectionId, fresh) {
  const key = JSON.stringify([platform, connectionId]);
  const cached = capabilities.get(key);

  if (!fresh && cached && cached.exp * 1000 - Date.now() > CAPABILITY_MARGIN_MS)
    return cached;

  const { publicKey } = await getFrameKey();
  const minted = await send('proxyCapability', {
    platform,
    connectionId,
    publicKey,
  });

  if (
    !minted ||
    typeof minted.capability !== 'string' ||
    typeof minted.aud !== 'string' ||
    typeof minted.connectionKey !== 'string'
  ) {
    throw new Error('The host returned no capability.');
  }

  capabilities.set(key, minted);

  return minted;
}

/**
 * Version 2 request signature headers, signed with this frame's key. With a
 * `connectionKey` (the key grant the host minted with the capability) the
 * request also sends it as `x-connection-key`, and the signature covers its
 * SHA-256 as a sixth line, so it cannot be swapped in transit.
 */
async function signV2(method, url, body, connectionKey) {
  const { privateKey, publicKey, agent } = await getFrameKey();
  const timestamp = Date.now();
  const bytes = new TextEncoder().encode(body ?? '');
  const digest = hex(await crypto.subtle.digest('SHA-256', bytes));
  const lines = ['atomic-request-v2', method, url, String(timestamp), digest];

  if (connectionKey !== undefined) {
    lines.push(
      hex(
        await crypto.subtle.digest(
          'SHA-256',
          new TextEncoder().encode(connectionKey),
        ),
      ),
    );
  }

  const message = lines.join('\n');
  const signature = b64url(
    await crypto.subtle.sign(
      { name: 'Ed25519' },
      privateKey,
      new TextEncoder().encode(message),
    ),
  );

  return {
    'x-atomic-agent': agent,
    'x-atomic-public-key': publicKey,
    'x-atomic-timestamp': String(timestamp),
    'x-atomic-signature': signature,
    'x-atomic-signature-version': '2',
    ...(connectionKey !== undefined
      ? { 'x-connection-key': connectionKey }
      : {}),
  };
}

function proxyTarget(aud, connectionId, platform, path, query) {
  if (typeof platform !== 'string' || !/^[a-z0-9-]{1,80}$/.test(platform))
    throw new Error('Invalid platform');
  if (typeof connectionId !== 'string' || !connectionId)
    throw new Error('connectionId is required');

  if (
    typeof path !== 'string' ||
    !path.startsWith('/') ||
    path.startsWith('//') ||
    /[\\#]/.test(path) ||
    path.length > 4096
  ) {
    throw new Error('Invalid proxy path');
  }

  const prefix = `/proxy/${encodeURIComponent(connectionId)}/${platform}/`;
  const url = new URL(`${prefix.slice(0, -1)}${path}`, aud);

  if (url.origin !== new URL(aud).origin || !url.pathname.startsWith(prefix))
    throw new Error('Invalid proxy path');

  for (const [k, v] of Object.entries(query ?? {})) {
    if (typeof v !== 'string') throw new Error('Invalid proxy query');
    url.searchParams.set(k, v);
  }

  return url;
}

function parseBody(text) {
  if (text === '') return null;

  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function proxyRequest({
  platform,
  connectionId,
  path,
  method,
  query,
  body,
  ifMatch,
}) {
  const verb = String(method).toUpperCase();
  if (!PROXY_METHODS.includes(verb)) throw new Error('Invalid proxy method');
  if (body !== undefined && typeof body !== 'string')
    throw new Error('A proxy request body is JSON text');
  if (body !== undefined && verb === 'GET')
    throw new Error('A GET proxy request has no body');
  if (ifMatch !== undefined && typeof ifMatch !== 'string')
    throw new Error('Invalid If-Match');

  const attempt = async fresh => {
    const cap = await capabilityFor(platform, connectionId, fresh);
    const url = proxyTarget(cap.aud, connectionId, platform, path, query).href;
    const headers = {
      Authorization: `Capability ${cap.capability}`,
      ...(await signV2(verb, url, body, cap.connectionKey)),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(ifMatch ? { 'If-Match': ifMatch } : {}),
    };

    // The frame has no network (CSP `connect-src 'none'`): the host sends the
    // request we signed, to the proxy only, and hands back the raw response.
    return send('proxyFetch', { url, method: verb, headers, body });
  };

  let response = await attempt(false);
  let parsed = parseBody(response.text);

  // The capability ran out between minting and use (a laptop lid, a slow
  // tab): mint a new one once. Any other refusal is the answer.
  if (response.status === 401 && parsed?.error === 'capability_expired') {
    response = await attempt(true);
    parsed = parseBody(response.text);
  }

  const headers = {};

  for (const name of PROXY_HEADERS) {
    const value = response.headers?.[name];
    if (typeof value === 'string') headers[name] = value;
  }

  return { status: response.status, headers, body: parsed };
}
