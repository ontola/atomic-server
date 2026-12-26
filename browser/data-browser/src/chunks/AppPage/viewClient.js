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
  else if (hostPort) hostPort.then(port => port.postMessage(message));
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
  const id = ++nextId;

  return new Promise((resolve, reject) => {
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
    post({ type: 'atomic.view.request', version: 1, id, op, args: payload });
  });
}

/** The names of all columns the app asked for, by subject. */
const columnNames = new Map();

/**
 * What to say when a value is asked or set by something that is not the
 * subject of a property, or undefined. It is mostly `undefined`: a column
 * looked up by a name it does not have.
 */
function notAProperty(property, verb) {
  if (/^(https?:\/\/|atomic:|did:|internal:|\/)/.test(property)) return;
  const names = [...columnNames.values()].join(', ');

  return `"${property}" is not a property: ${verb} a value by the subject of its column. ${names ? `store.getColumns gave: ${names}.` : 'store.getColumns(rowClass) has those by name.'}`;
}

function refuseUnknown(propVals) {
  for (const property of Object.keys(propVals ?? {})) {
    const mistake = notAProperty(property, 'set');
    if (mistake) throw new Error(mistake);
  }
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

      throw new Error(
        `${call}: \`${key}\`${of} is undefined, which would match everything. The subject of a resource is its \`.subject\`; tables and columns are in store.getData().`,
      );
    }
}

/** Mistakes in reading that were logged. An app may read a column that is not
 *  always there, so those are no error. */
const logged = new Set();

/** Hears of every change that waits for a `save`. Only in a check, which sets
 *  it (`checkClient` in `appCheck.ts`). */
// oxlint-disable-next-line no-unassigned-vars
let onStaged;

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
    get(property) {
      const mistake = notAProperty(property, 'read');

      if (mistake && !logged.has(mistake)) {
        logged.add(mistake);
        console.error(mistake);
      }

      return props[property];
    },
    set(property, value) {
      refuseUnknown({ [property]: value });
      props[property] = value;
      changed.add(property);
      removed.delete(property);
      onStaged?.(changed, property, title);

      return this;
    },
    remove(property) {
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
  const data = await store.getData();

  return [data, ...Object.values(data?.tables ?? {})].find(
    each => each?.table && each.rowClass === rowClass,
  )?.table;
}

/** The property of each column of a class (`store.getColumns`). */
async function columnsOf(cls) {
  const columns = {};
  /** Undefined when two columns could be meant. */
  const others = new Map();

  for (const list of ['requires', 'recommends']) {
    const properties = await store.getMany(cls.get(`${PROPERTIES}${list}`));

    for (const property of properties) {
      if (property.error) continue;
      const { subject } = property;
      const key = String(property.get(`${PROPERTIES}shortname`));
      const name = property.get(`${PROPERTIES}name`) ?? key;
      columns[key] = subject;
      columnNames.set(subject, name);

      for (const other of new Set([
        name,
        name.toLowerCase(),
        key.replaceAll('-', '_'),
        key.replace(/-(.)/g, (_, letter) => letter.toUpperCase()),
      ]))
        others.set(other, others.has(other) ? undefined : subject);
    }
  }

  for (const [name, value] of others)
    if (value && !Object.hasOwn(columns, name))
      Object.defineProperty(columns, name, {
        value,
        writable: true,
        configurable: true,
        enumerable: false,
      });

  return columns;
}

/** A table as `getData()` gives it, with its columns. */
async function withColumns(each) {
  const { rowClass } = each;
  if (!rowClass) return { ...each, columns: {} };

  try {
    // Nobody asked for these yet, so not finding them says nothing (a check
    // would hold back its verdict).
    const { subject, props, title } = await send('get', {
      subject: rowClass,
      unasked: true,
    });

    return {
      ...each,
      columns: await columnsOf(makeResource(subject, props, title)),
    };
  } catch {
    return Object.defineProperty({ ...each }, 'columns', {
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
  refuseUnknown(propVals);
  for (const [property, value] of Object.entries(propVals))
    refuseUndefined('store.ui.list', { property, value });
  if (!table) ({ table, rowClass } = await store.getData());
  const shownTable = await store.getResource(table);
  rowClass ??= shownTable.get(`${PROPERTIES}classtype`);
  const [{ title: rowName }, { locale }] = await Promise.all([
    store.getResource(rowClass),
    store.ui.environment(),
  ]);
  const columns = await shownColumns(rowClass, Object.keys(propVals));
  const links = columns.filter(({ type }) =>
    /^(atomicURL|resourceArray)$/.test(type),
  );
  const nameOf = row => (row.title === row.subject ? rowName : row.title);
  const texts = LIST_TEXTS[locale?.slice(0, 2)] ?? LIST_TEXTS.en;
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
    const content = render
      ? await render(row)
      : await nameAndValues(row, columns, locale, texts);
    const item = element(
      'li',
      '',
      element('div', 'atomic-list-row', ...[content ?? []].flat()),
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
  const wanted = Object.entries(propVals);

  const draw = async () => {
    const shown = (await store.getRows({ table, rowClass }))
      .filter(row =>
        wanted.every(([property, value]) => holds(row.get(property), value)),
      )
      .filter(filter)
      .sort(inOrder);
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
          links.flatMap(({ subject }) => row.get(subject) ?? []),
        ),
      ]),
    ]);
    await onChange?.(shown);
  };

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
  await refresh();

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
  const properties = await store.getMany(
    Object.values(await store.getColumns(rowClass)),
  );

  return properties
    .filter(
      each =>
        !each.error &&
        each.subject !== `${PROPERTIES}name` &&
        !without.includes(each.subject),
    )
    .map(each => ({
      subject: each.subject,
      name: columnNames.get(each.subject),
      type: String(each.get(`${PROPERTIES}datatype`)).replace(DATATYPES, ''),
    }));
}

async function nameAndValues(row, columns, locale, texts) {
  const values = element('dl', 'atomic-list-values');

  for (const { subject, name, type } of columns) {
    const text = await textOf(row.get(subject), type, locale, texts);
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

  return [
    // A row without a name has its values.
    ...(row.title === row.subject && values.childNodes.length > 0
      ? []
      : [element('strong', '', row.title === row.subject ? '…' : row.title)]),
    ...(values.childNodes.length > 0 ? [values] : []),
  ];
}

/** A value as a person reads it. */
async function textOf(value, type, locale, texts) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value === 'boolean') return texts[value ? 4 : 5];
  if (typeof value === 'number' && type !== 'timestamp')
    return value.toLocaleString(locale);

  if (type === 'timestamp' || type === 'date')
    return new Date(value).toLocaleString(locale, {
      dateStyle: 'medium',
      // A day is the same one everywhere.
      ...(type === 'date' ? { timeZone: 'UTC' } : { timeStyle: 'short' }),
    });

  if (type === 'atomicURL' || type === 'resourceArray') {
    const linked = await store.getMany([value].flat());

    return linked
      .map(each => each.title ?? '')
      .filter(Boolean)
      .join(', ');
  }

  return typeof value === 'string' ? value : JSON.stringify(value);
}

export const store = {
  files: {
    upload: file => send('uploadFile', { file }),
    read: subject => send('readFile', { subject }),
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
   * The table of this app, `{ table, rowClass, columns, tables }`: `columns`
   * as `getColumns` gives them, and in `tables` the same for each of its
   * tables, by name. An app that found no `columns` here once broke as soon as
   * there was a row to show.
   */
  async getData() {
    const data = await send('data', {});
    if (!data?.table) return data;

    const [own, tables] = await Promise.all([
      withColumns(data),
      Promise.all(
        Object.entries(data.tables ?? {}).map(async ([key, each]) => [
          key,
          await withColumns(each),
        ]),
      ),
    ]);

    if (data.tables) own.tables = Object.fromEntries(tables);

    return own;
  },

  async getResource(subject) {
    const result = await send('get', { subject });

    return makeResource(result.subject, result.props, result.title);
  },

  /**
   * Subjects of a collection, like `CollectionBuilder` builds: `property` and
   * `value`, more `filters` (`[{ property, value }]`, at most 10), `sortBy`,
   * `sortDesc`. Every member (at most 500), or one `page` of `pageSize` (up
   * to 100).
   */
  async query(args) {
    for (const each of [args, ...[args?.filters ?? []].flat()])
      refuseUndefined('store.query', each);

    return send('query', { ...args });
  },

  /** Full-text search: subjects, optionally of class `isA` (one or a list) or
   *  under `parents`. */
  async search(text, options = {}) {
    refuseUndefined('store.search', options, ['isA', 'parents']);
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
      throw new Error(
        `getMany reads at most ${MAX_GET_MANY} subjects at a time; ask in batches`,
      );
    }

    if (list.length === 0) return [];

    const results = await send('getMany', { subjects: list });

    return results.map(entry =>
      entry.error === undefined
        ? makeResource(entry.subject, entry.props, entry.title)
        : { subject: entry.subject, error: entry.error },
    );
  },

  /**
   * The columns of a table by their key (the property's shortname), as
   * property subjects: `row.get((await store.getColumns(rowClass)).rate)`.
   * The name a column shows works too (`columns['Hourly rate']`), but is not
   * listed: going over the columns gives each of them once.
   * Those an app declares in its catalog entry (`app-schema`) are among them,
   * except on a host from before that, so check that a key is there.
   */
  async getColumns(rowClass) {
    return columnsOf(await store.getResource(rowClass));
  },

  /** Every row of a table, given as `getData()` names it, without its views. */
  async getRows(of) {
    refuseUndefined('store.getRows', of, ['table', 'rowClass']);
    const { table, rowClass } = of;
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
      rows.push(...(await store.getMany(subjects)));
      if (subjects.length < MAX_GET_MANY) break;
    }

    // One that was just deleted cannot be read anymore.
    return rows.filter(row => !row.error && row.hasClasses(rowClass));
  },

  /**
   * Creates a resource. `parent` defaults to the app, which is the one place
   * a view may always write.
   */
  async newResource({ parent, isA = [], propVals = {} } = {}) {
    refuseUnknown(propVals);
    const result = await send('create', { parent, isA, propVals });

    return makeResource(result.subject, result.props, result.title);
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
    for (const intent of Array.isArray(intents) ? intents : [])
      refuseUnknown(intent?.set);

    return send('apply', { intents });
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
  subscribe(subject, handler) {
    const listener = data => {
      if (
        data?.type === 'atomic.view.change' &&
        data.version === 1 &&
        data.subject === subject
      ) {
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
      const args = subject
        ? { subject }
        : {
            class: classSubject,
            parent: parent ?? (await tableOf(classSubject)),
            propVals,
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
