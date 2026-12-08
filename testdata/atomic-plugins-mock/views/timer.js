const NAME = 'https://atomicdata.dev/properties/name';

const css = `
.timer { height: 100%; min-height: 0; display: flex; flex-direction: column; padding: .5rem; gap: .5rem; }
.timer [hidden] { display: none; }
.timer-toolbar { display: flex; align-items: center; flex-wrap: wrap; gap: .5rem; }
.timer-toolbar > input { flex: 1 1 12rem; min-width: 0; background: var(--t-color-bg, Canvas); padding: .4rem .6rem; }
.timer-toolbar > input, .timer button, .timer-edit :is(input, select, textarea) { color: inherit; font: inherit; border: 1px solid var(--t-color-bg-2, ButtonFace); border-radius: var(--t-radius, .4rem); }
.timer button { cursor: pointer; background: var(--t-color-bg, Canvas); padding: .25rem .55rem; }
.timer button:hover:not(:disabled) { background: var(--t-color-bg-1, ButtonFace); }
.timer button:disabled { opacity: .6; cursor: default; }
.timer :is(button, input, select, textarea, .timer-scroll):focus-visible { outline: 2px solid var(--t-color-main, Highlight); outline-offset: -2px; }
.timer label { display: inline-flex; align-items: center; gap: .35rem; padding: .25rem; }
.timer-scroll { min-height: 0; overflow: auto; border: 1px solid var(--t-color-bg-2, ButtonFace); border-radius: var(--t-radius, .4rem); }
.timer table { border-collapse: separate; border-spacing: 0; width: 100%; font-size: .9rem; }
.timer th, .timer td { text-align: start; padding: .4rem .65rem; border-bottom: 1px solid var(--t-color-bg-2, ButtonFace); border-inline-end: 1px solid var(--t-color-bg-2, ButtonFace); }
.timer td { background: var(--t-color-bg, Canvas); }
.timer th:last-child, .timer td:last-child { border-inline-end: 0; }
.timer tbody tr:last-child td { border-bottom: 0; }
.timer thead th { position: sticky; top: 0; z-index: 1; background: var(--t-color-bg-1, ButtonFace); white-space: nowrap; }
.timer .timer-actions, .timer .timer-time { white-space: nowrap; }
.timer .timer-time { font-variant-numeric: tabular-nums; }
.timer .timer-running { color: var(--t-color-success, currentColor); font-weight: 600; }
.timer .timer-stop { color: var(--t-color-alert, currentColor); }
.timer .timer-field { min-width: 8rem; max-width: 25rem; overflow-wrap: anywhere; }
.timer .timer-cell-button, .timer .timer-sort, .timer .timer-open { text-align: start; border-color: transparent; background: transparent; padding: .15rem .25rem; }
.timer .timer-cell-button { width: 100%; overflow-wrap: anywhere; white-space: normal; }
.timer .timer-sort { display: inline-flex; gap: .4rem; align-items: center; font-weight: inherit; }
.timer-edit { display: flex; flex-wrap: wrap; gap: .25rem; align-items: start; }
.timer-edit :is(input, select, textarea) { width: 100%; min-width: 7rem; background: var(--t-color-bg, Canvas); padding: .2rem .3rem; }
.timer-edit textarea { min-height: 4.5rem; resize: vertical; }
.timer-edit [aria-invalid="true"] { border-color: var(--t-color-alert, currentColor); }
.timer-error, .timer-status { margin: 0; }
.timer-error { color: var(--t-color-alert, currentColor); }
`;

function element(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined) node.textContent = content;

  return node;
}

function readInstant(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string') return undefined;

  // Match the native duration formula's interpretation of a date with no zone.
  const civil = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (civil) {
    const local = new Date(0);
    local.setFullYear(Number(civil[1]), Number(civil[2]) - 1, Number(civil[3]));
    local.setHours(0, 0, 0, 0);

    return local.getTime();
  }

  const timestamp = Date.parse(value);

  return Number.isNaN(timestamp) ? undefined : timestamp;
}

function clock(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);

  return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

function datatypeName(datatype) {
  return typeof datatype === 'string' ? datatype.split('/').at(-1) : '';
}

function valueLabel(value, datatype, options, locale) {
  if (value === undefined || value === null || value === '') return '—';
  if (datatypeName(datatype) === 'timestamp') {
    const ms = readInstant(value);
    const date = ms === undefined ? undefined : new Date(ms);

    return date && Number.isFinite(date.getTime())
      ? date.toLocaleString(locale)
      : '—';
  }
  if (Array.isArray(value)) {
    return (
      value.map(item => options?.get(item) ?? valueLabel(item)).join(', ') ||
      '—'
    );
  }
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'object') return JSON.stringify(value);

  return options?.get(value) ?? String(value);
}

const inputTypes = {
  string: 'text',
  text: 'text',
  slug: 'text',
  integer: 'number',
  float: 'number',
  date: 'date',
  timestamp: 'datetime-local',
};

function inlineEditor(datatype, value, label) {
  const name = datatypeName(datatype);
  if (name === 'boolean') {
    const select = element('select');
    for (const [option, label] of [
      ['', 'Unset'],
      ['yes', 'Yes'],
      ['no', 'No'],
    ]) {
      const row = element('option', null, label);
      row.value = option;
      select.append(row);
    }
    select.value = typeof value === 'boolean' ? (value ? 'yes' : 'no') : '';
    select.setAttribute('aria-label', label);

    return {
      input: select,
      read: () => (select.value === '' ? null : select.value === 'yes'),
    };
  }

  if (!Object.hasOwn(inputTypes, name) && name !== 'markdown') return;
  const input = element(name === 'markdown' ? 'textarea' : 'input');
  input.setAttribute('aria-label', label);
  if (name !== 'markdown') input.type = inputTypes[name];
  if (name === 'integer') input.step = '1';
  if (name === 'float') input.step = 'any';
  if (name === 'slug') input.pattern = '[a-z0-9]+(?:-[a-z0-9]+)*';
  if (name === 'timestamp') {
    input.step = '0.001';
    const ms = readInstant(value);
    const date = ms === undefined ? undefined : new Date(ms);
    if (date && Number.isFinite(date.getTime())) {
      const local = new Date(
        date.getTime() - date.getTimezoneOffset() * 60_000,
      );
      if (Number.isFinite(local.getTime()))
        input.value = local.toISOString().slice(0, -1);
    }
  } else {
    input.value = value == null ? '' : String(value);
  }

  return {
    input,
    read() {
      if (!input.reportValidity())
        throw new Error('Enter a valid value for this field.');
      if (input.value === '') return null;
      if (name === 'integer' && !Number.isSafeInteger(input.valueAsNumber)) {
        throw new Error('Enter a whole number in the supported range.');
      }
      if (name === 'integer' || name === 'float') return input.valueAsNumber;
      if (name === 'timestamp') {
        const parsed = readInstant(input.value);
        if (parsed === undefined)
          throw new Error('Enter a valid date and time.');

        return parsed;
      }

      return input.value;
    },
  };
}

function button(label, testid, onClick) {
  const control = element('button', null, label);
  control.type = 'button';
  if (testid) control.dataset.testid = testid;
  control.addEventListener('click', onClick);

  return control;
}

export async function view({ root, store }) {
  const collection = store.collection;
  const container = element('section', 'timer');
  container.dataset.testid = 'timer-view';
  container.setAttribute('aria-label', 'Timer');
  const toolbar = element('div', 'timer-toolbar');
  toolbar.hidden = true;
  const name = element('input');
  name.type = 'text';
  name.placeholder = 'What are you working on?';
  name.dataset.testid = 'timer-new-input';
  name.setAttribute('aria-label', name.placeholder);
  const start = element('button', null, 'Start');
  start.type = 'button';
  start.dataset.testid = 'timer-start-new';
  const exclusiveLabel = element('label');
  const exclusive = element('input');
  exclusive.type = 'checkbox';
  exclusive.dataset.testid = 'timer-exclusive';
  exclusiveLabel.title = 'Stop other running entries when one starts';
  exclusiveLabel.append(exclusive, 'One at a time');
  toolbar.append(name, start, exclusiveLabel);

  const error = element('p', 'timer-error');
  error.setAttribute('role', 'alert');
  error.hidden = true;
  const status = element('p', 'timer-status', 'Loading timer…');
  status.setAttribute('role', 'status');
  const scroll = element('div', 'timer-scroll');
  scroll.setAttribute('role', 'region');
  scroll.setAttribute('aria-label', 'Time entries');
  scroll.tabIndex = 0;
  scroll.hidden = true;
  const table = element('table');
  table.setAttribute('aria-label', 'Time entries');
  scroll.append(table);
  container.append(toolbar, error, status, scroll);
  root.replaceChildren(element('style', null, css), container);

  let snapshot;
  let disposed = false;
  let pending = false;
  let dirty = false;
  let refreshJob;
  let clockCells = [];
  let editing;
  let restoreFocus;

  function showError(reason) {
    error.textContent =
      reason instanceof Error ? reason.message : String(reason);
    error.hidden = false;
  }

  function tick() {
    const now = Date.now();
    for (const [cell, from] of clockCells) cell.textContent = clock(now - from);
  }

  function updateControls() {
    const { start: startProp, end: endProp } = snapshot?.bindings ?? {};
    toolbar.hidden = !startProp || !endProp || !snapshot?.canWrite;
    exclusive.checked = snapshot?.config?.exclusive !== false;
    start.disabled = pending || !!editing;
    exclusive.disabled = pending || !!editing;

    table.querySelectorAll('button[data-mutation]').forEach(control => {
      control.disabled = pending || !!editing;
    });
  }

  function closeEditor() {
    if (!editing) return;
    const { subject, property } = editing;
    restoreFocus = { subject, control: property };
    editing = undefined;
    render();
  }

  function editField(cell, row, property, datatype, label) {
    if (pending || editing) return;
    const previous = row.props?.[property];
    const editor = inlineEditor(datatype, previous, label);
    if (!editor) {
      openRow(row.subject);

      return;
    }
    if (property === NAME) editor.input.required = true;

    const form = element('div', 'timer-edit');
    const cancel = button('Cancel', undefined, closeEditor);
    const save = element('button', null, 'Save');
    save.type = 'button';
    form.append(editor.input, save, cancel);
    editing = { subject: row.subject, property };
    const currentEdit = editing;
    const draft = editor.input.value;
    cell.replaceChildren(form);
    error.hidden = true;
    updateControls();

    form.addEventListener('keydown', event => {
      if (event.key === 'Escape' && !pending) {
        event.preventDefault();
        event.stopPropagation();
        closeEditor();
      }
    });
    editor.input.addEventListener('keydown', event => {
      if (
        event.key === 'Enter' &&
        !event.isComposing &&
        (!(editor.input instanceof HTMLTextAreaElement) ||
          event.ctrlKey ||
          event.metaKey)
      ) {
        event.preventDefault();
        save.click();
      }
    });
    editor.input.addEventListener('input', () =>
      editor.input.removeAttribute('aria-invalid'),
    );
    save.addEventListener('click', async () => {
      if (pending) return;
      if (editor.input.value === draft) {
        closeEditor();

        return;
      }

      try {
        const value = editor.read();
        pending = true;
        save.disabled = true;
        cancel.disabled = true;
        error.hidden = true;
        await refresh();
        if (editing !== currentEdit || disposed) return;
        const latest = snapshot.rows.find(
          candidate => candidate.subject === row.subject,
        );
        if (!Object.is(previous, latest?.props?.[property])) {
          throw new Error(
            'This field changed. Cancel and reopen it to see the latest value.',
          );
        }
        await collection.patch(row.subject, { [property]: value });
        await refresh();
        pending = false;
        if (editing === currentEdit) closeEditor();
      } catch (reason) {
        editor.input.setAttribute('aria-invalid', 'true');
        showError(reason);
      } finally {
        pending = false;
        save.disabled = false;
        cancel.disabled = false;
        updateControls();
        if (!disposed) await refresh();
      }
    });

    editor.input.focus();
  }

  function openRow(subject) {
    Promise.resolve(collection.open(subject)).catch(showError);
  }

  function render() {
    if (!snapshot) return;
    const { start: startProp, end: endProp } = snapshot.bindings ?? {};
    if (!startProp || !endProp || startProp === endProp) {
      editing = undefined;
      updateControls();
      status.textContent =
        'This timer needs separate start and end timestamp properties.';
      status.hidden = false;
      scroll.hidden = true;
      clockCells = [];

      return;
    }

    const fields = new Map(
      snapshot.properties.map(property => [property.subject, property]),
    );
    const columns = [...new Set(snapshot.columns ?? fields.keys())].filter(
      property => fields.has(property),
    );
    // Keep an active editor mounted while snapshots arrive. They still update
    // the authorization and conflict checks used on save.
    if (editing) {
      const current = snapshot.rows.find(
        row => row.subject === editing.subject,
      );
      if (
        current?.canWrite &&
        snapshot.canWrite &&
        columns.includes(editing.property)
      )
        return;
      editing = undefined;
    }
    updateControls();

    const labels = new Map(
      columns.map(property => [
        property,
        property === NAME
          ? 'Name'
          : fields.get(property).shortname?.replaceAll('-', ' ') || 'Field',
      ]),
    );
    const tags = new Map(
      Object.entries(snapshot.options ?? {}).map(([property, values]) => [
        property,
        new Map(values.map(tag => [tag.subject, tag.title])),
      ]),
    );
    const active = table.contains(document.activeElement)
      ? document.activeElement
      : undefined;
    const focus = restoreFocus ?? {
      subject: active?.closest('tr')?.dataset.subject,
      control: active?.dataset.control,
    };
    restoreFocus = undefined;
    let nextFocus;
    function remember(control, key, subject) {
      control.dataset.control = key;
      if (key === focus.control && subject === focus.subject)
        nextFocus = control;
    }

    const head = element('thead');
    const headers = element('tr');
    function heading(label, property) {
      const cell = element('th');
      cell.scope = 'col';
      if (property && typeof collection.sort === 'function') {
        const sort = button(label, undefined, () => {
          void run(() => collection.sort(property), false);
        });
        sort.classList.add('timer-sort');
        sort.dataset.mutation = '';
        sort.disabled = pending;
        sort.setAttribute('aria-label', `Sort by ${label}`);
        if (snapshot.sorting?.property === property) {
          const descending = snapshot.sorting.descending;
          cell.setAttribute(
            'aria-sort',
            descending ? 'descending' : 'ascending',
          );
          const arrow = element('span', null, descending ? '↓' : '↑');
          arrow.setAttribute('aria-hidden', 'true');
          sort.append(arrow);
        }
        remember(sort, property);
        cell.append(sort);
      } else {
        cell.textContent = label;
      }
      headers.append(cell);
    }
    for (const property of columns) heading(labels.get(property), property);
    heading('Duration');
    if (snapshot.canWrite) heading('Timer');
    heading('Open');
    head.append(headers);

    const body = element('tbody');
    clockCells = [];
    for (const row of snapshot.rows) {
      const line = element('tr');
      line.dataset.subject = row.subject;
      const props = row.props ?? {};
      const title = row.title || props[NAME] || 'Untitled entry';
      const from = readInstant(props[startProp]);
      const until = readInstant(props[endProp]);
      const running = from !== undefined && until === undefined;
      line.dataset.running = String(running);

      for (const property of columns) {
        const cell = element('td', 'timer-field');
        const isTimestamp = property === startProp || property === endProp;
        if (isTimestamp) cell.classList.add('timer-time');
        const datatype =
          property === NAME
            ? 'string'
            : isTimestamp
              ? 'timestamp'
              : fields.get(property)?.datatype;
        const label =
          property === NAME
            ? title
            : valueLabel(
                props[property],
                datatype,
                tags.get(property),
                snapshot.locale,
              );
        if (snapshot.canWrite && row.canWrite) {
          const editLabel = `Edit ${labels.get(property)} for ${title}`;
          const edit = button(label, undefined, () => {
            editField(cell, row, property, datatype, editLabel);
          });
          edit.classList.add('timer-cell-button');
          edit.dataset.mutation = '';
          edit.disabled = pending;
          edit.setAttribute('aria-label', editLabel);
          remember(edit, property, row.subject);
          cell.append(edit);
        } else {
          cell.textContent = label;
        }
        line.append(cell);
      }

      const duration = element('td', 'timer-time', '—');
      duration.dataset.testid = 'derived-duration';
      if (running) {
        duration.classList.add('timer-running');
        duration.title = 'Running';
        duration.textContent = clock(Date.now() - from);
        clockCells.push([duration, from]);
      } else if (from !== undefined && until !== undefined) {
        duration.textContent = clock(until - from);
      }
      line.append(duration);

      if (snapshot.canWrite) {
        const actions = element('td', 'timer-actions');
        actions.dataset.testid = 'timer-cell-action';
        actions.dataset.running = String(running);
        if (row.canWrite || (from !== undefined && !running)) {
          const action = running
            ? 'stop'
            : from === undefined
              ? 'start'
              : 'resume';
          const label = { stop: 'Stop', start: 'Start', resume: 'Start again' }[
            action
          ];
          const control = button(label, `timer-${action}`, () => {
            void run(() =>
              collection.timerAction({ action, subject: row.subject }),
            );
          });
          control.dataset.mutation = '';
          control.disabled = pending;
          control.setAttribute('aria-label', `${label} ${title}`);
          if (running) control.classList.add('timer-stop');
          remember(control, 'timer', row.subject);
          actions.append(control);
        }
        line.append(actions);
      }
      const openCell = element('td');
      const open = button('Open', undefined, () => openRow(row.subject));
      open.classList.add('timer-open');
      open.title = `Open ${title}`;
      open.setAttribute('aria-label', open.title);
      remember(open, 'open', row.subject);
      openCell.append(open);
      line.append(openCell);
      body.append(line);
    }

    table.replaceChildren(head, body);
    if (nextFocus) nextFocus.focus({ preventScroll: true });
    status.textContent = snapshot.rows.length ? '' : 'No time entries yet.';
    status.hidden = snapshot.rows.length > 0;
    scroll.hidden = false;
  }

  function refresh() {
    dirty = true;
    if (!refreshJob) {
      refreshJob = (async () => {
        while (dirty && !disposed) {
          dirty = false;
          try {
            const next = await collection.snapshot();
            if (disposed) return;
            snapshot = next;
            render();
          } catch (reason) {
            if (!disposed) {
              status.hidden = true;
              showError(reason);
            }
          }
        }
      })().finally(() => {
        refreshJob = undefined;
      });
    }

    return refreshJob;
  }

  async function run(mutate, requiresWrite = true) {
    if (
      pending ||
      editing ||
      disposed ||
      (requiresWrite && !snapshot?.canWrite)
    )
      return;
    const active = table.contains(document.activeElement)
      ? document.activeElement
      : undefined;
    pending = true;
    error.hidden = true;
    updateControls();
    try {
      await mutate();
    } catch (reason) {
      if (!disposed) showError(reason);
    } finally {
      if (!disposed) {
        pending = false;
        if (
          document.activeElement === document.body &&
          active?.dataset.control
        ) {
          restoreFocus = {
            subject: active.closest('tr')?.dataset.subject,
            control: active.dataset.control,
          };
        }
        updateControls();
        await refresh();
      }
    }
  }

  start.addEventListener('click', () => {
    const draft = name.value;
    void run(async () => {
      await collection.timerAction({
        action: 'create',
        name: draft.trim() || 'Untitled entry',
      });
      if (name.value === draft) name.value = '';
    });
  });
  name.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      start.click();
    }
  });
  exclusive.addEventListener('change', () => {
    const next = exclusive.checked;
    void run(() => collection.setConfig({ exclusive: next }));
  });

  const unsubscribe = collection.subscribe(() => {
    void refresh();
  });
  const interval = setInterval(tick, 1000);
  window.addEventListener(
    'pagehide',
    () => {
      disposed = true;
      unsubscribe();
      clearInterval(interval);
    },
    { once: true },
  );

  await refresh();
}
