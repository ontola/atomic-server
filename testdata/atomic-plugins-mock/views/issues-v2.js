/**
 * Sandboxed collection view for an Atomic table's Issues presentation.
 * The host supplies a collection-scoped snapshot and enforces every write.
 * This module deliberately has no access to the Store outside that collection.
 */
const NAME = 'https://atomicdata.dev/properties/name';
const CREATED_AT = 'https://atomicdata.dev/properties/createdAt';
const DONE = 'https://atomicdata.dev/task/v1/done';
const CLOSED_TITLES = /^(done|closed|complete|completed|resolved|cancelled|canceled|won'?t fix)$/i;

const strings = value =>
  Array.isArray(value) ? value.filter(item => typeof item === 'string') : [];

function isClosed(snapshot, row, statusProperty) {
  const prop = snapshot.properties.find(item => item.subject === statusProperty);
  const value = row.props?.[statusProperty];

  if (/(^|\/)boolean$/i.test(prop?.datatype ?? '')) return value === true;

  const closed = new Set(
    (snapshot.options?.[statusProperty] ?? [])
      .filter(option => option.subject === DONE || CLOSED_TITLES.test(option.title?.trim() ?? ''))
      .map(option => option.subject),
  );

  return strings(value).some(subject => closed.has(subject));
}

function closedStatusSubjects(snapshot, property) {
  return new Set(
    (snapshot.options?.[property] ?? [])
      .filter(option => option.subject === DONE || CLOSED_TITLES.test(option.title?.trim() ?? ''))
      .map(option => option.subject),
  );
}

function timeAgo(value, now = Date.now()) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '';
  const delta = value - now;
  const abs = Math.abs(delta);
  const units = [
    ['year', 31_536_000_000],
    ['month', 2_592_000_000],
    ['week', 604_800_000],
    ['day', 86_400_000],
    ['hour', 3_600_000],
    ['minute', 60_000],
  ];
  const [unit, size] = units.find(([, size]) => abs >= size) ?? ['minute', 60_000];
  const amount = Math.round(delta / size);

  return new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' }).format(
    amount,
    unit,
  );
}

function createStyles(doc) {
  const style = doc.createElement('style');
  style.textContent = `
    .atomic-issues { color-scheme: light dark; color: CanvasText; background: Canvas; min-height: 100%; padding: .5rem; font: 14px/1.45 system-ui, sans-serif; }
    .atomic-issues *, .atomic-issues *::before, .atomic-issues *::after { box-sizing: border-box; }
    .ai-toolbar, .ai-new, .ai-tabs, .ai-row, .ai-title-line, .ai-meta, .ai-side { display: flex; align-items: center; gap: .55rem; }
    .ai-toolbar { margin-bottom: .75rem; }
    .ai-search { flex: 1; min-width: 8rem; }
    .atomic-issues input, .atomic-issues button { font: inherit; color: inherit; }
    .atomic-issues input { min-width: 0; border: 1px solid color-mix(in srgb, CanvasText 22%, transparent); border-radius: .35rem; padding: .45rem .6rem; background: Canvas; }
    .atomic-issues button { border: 1px solid color-mix(in srgb, CanvasText 22%, transparent); border-radius: .35rem; padding: .35rem .65rem; background: transparent; cursor: pointer; }
    .atomic-issues button:hover { background: color-mix(in srgb, CanvasText 8%, transparent); }
    .atomic-issues button:disabled { opacity: .55; cursor: default; }
    .atomic-issues :focus-visible { outline: 2px solid Highlight; outline-offset: 2px; }
    .ai-new { margin: 0 0 .75rem; flex-wrap: wrap; }
    .ai-new input { flex: 1; }
    .ai-box { border: 1px solid color-mix(in srgb, CanvasText 20%, transparent); border-radius: .45rem; overflow: hidden; }
    .ai-tabs { padding: .5rem .75rem; background: color-mix(in srgb, CanvasText 5%, Canvas); }
    .ai-tabs button[aria-pressed="true"] { font-weight: 650; }
    .ai-list { list-style: none; margin: 0; padding: 0; }
    .ai-row { align-items: flex-start; padding: .6rem .8rem; border-top: 1px solid color-mix(in srgb, CanvasText 14%, transparent); }
    .ai-row:hover, .ai-row:focus-within { background: color-mix(in srgb, CanvasText 5%, Canvas); }
    .ai-icon { flex: 0 0 1.2rem; margin-top: .08rem; text-align: center; }
    .ai-icon-open { color: #1a7f37; } .ai-icon-closed { color: #8250df; }
    .ai-body { flex: 1; min-width: 0; }
    .ai-title-line { flex-wrap: wrap; gap: .35rem; }
    .ai-title { border: 0 !important; padding: 0 !important; font-weight: 650; text-align: left; overflow-wrap: anywhere; }
    .ai-tag { padding: .05rem .4rem; border-radius: 999px; background: color-mix(in srgb, CanvasText 9%, Canvas); font-size: .78em; }
    .ai-meta { color: color-mix(in srgb, CanvasText 62%, transparent); font-size: .82em; }
    .ai-side { flex: 0 0 auto; }
    .ai-toggle { opacity: 0; font-size: .85em !important; }
    .ai-row:hover .ai-toggle, .ai-row:focus-within .ai-toggle { opacity: 1; }
    .ai-empty, .ai-message { padding: 1.6rem .8rem; text-align: center; color: color-mix(in srgb, CanvasText 62%, transparent); }
    .ai-error { color: #b3261e; }
    @media (max-width: 520px) { .ai-toggle { opacity: 1; } .ai-row { gap: .35rem; padding-inline: .5rem; } }
    .ai-comments { display: inline-flex; gap: .35rem; align-items: center; color: var(--t-color-text-light, #555); font-size: .85em; }
    .ai-comments[data-unseen='true'] { color: var(--t-color-main, #294cdb); }
    .ai-comment-icon { position: relative; display: inline-block; border: 1.25px solid currentColor; border-radius: 45%; width: .9em; height: .7em; }
    .ai-comment-icon::after { content: ''; position: absolute; bottom: -.18em; left: .05em; width: .25em; height: .24em; border-left: 1px solid currentColor; transform: skewY(-32deg); }
  `;

  return style;
}

/** Host entry point: `view({ root, store })`. */
export async function view({ root, store }) {
  const doc = root.ownerDocument;
  const collection = store.collection;
  if (!collection?.snapshot || !collection?.subscribe) {
    root.textContent = 'This host does not support collection views.';
    return;
  }

  const state = {
    snapshot: undefined,
    filter: 'open',
    search: '',
    creating: false,
    draft: '',
    loading: true,
    error: '',
    stopped: false,
    request: 0,
    commentScope: undefined,
    commentSummaries: Object.create(null),
  };
  const style = createStyles(doc);
  root.classList.add('atomic-issues');

  const el = (tag, text, className) => {
    const node = doc.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;

    return node;
  };
  const button = (label, action, className) => {
    const node = el('button', label, className);
    node.type = 'button';
    node.addEventListener('click', action);

    return node;
  };
  const showError = error => {
    state.error = error instanceof Error ? error.message : String(error);
    render();
  };

  const render = () => {
    const active = doc.activeElement;
    const activeKey = active && root.contains(active) ? active.dataset.key : '';
    const selection = active && typeof active.selectionStart === 'number'
      ? [active.selectionStart, active.selectionEnd ?? active.selectionStart]
      : undefined;
    const page = el('section', undefined, 'ai-page');
    const toolbar = el('div', undefined, 'ai-toolbar');
    const search = el('input', undefined, 'ai-search');
    search.type = 'search';
    search.placeholder = 'Filter by title or #number';
    search.setAttribute('aria-label', 'Filter by title or number');
    search.value = state.search;
    search.dataset.key = 'search';
    search.addEventListener('input', event => {
      state.search = event.currentTarget.value;
      render();
    });
    toolbar.append(search);
    const snapshot = state.snapshot;
    const statusProperty = snapshot?.bindings?.status;
    const writable = !!snapshot?.canWrite;

    if (writable && !state.creating) {
      const rowName = snapshot.classTitle || 'Issue';
      toolbar.append(button(`New ${rowName.toLowerCase()}`, () => {
        state.creating = true;
        state.error = '';
        render();
        root.querySelector('[data-key="new-title"]')?.focus();
      }));
    }
    page.append(toolbar);

    if (state.creating) {
      const form = el('div', undefined, 'ai-new');
      const input = el('input');
      input.placeholder = 'Title';
      input.setAttribute('aria-label', `New ${(snapshot?.classTitle || 'issue').toLowerCase()} title`);
      input.value = state.draft;
      input.dataset.key = 'new-title';
      input.addEventListener('input', event => {
        state.draft = event.currentTarget.value;
        submit.disabled = !state.draft.trim();
      });
      input.addEventListener('keydown', event => {
        if (event.key === 'Enter') {
          event.preventDefault();
          if (state.draft.trim()) void createIssue();
          return;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          state.creating = false;
          state.draft = '';
          render();
        }
      });
      const submit = el('button', 'Submit');
      submit.type = 'button';
      submit.disabled = !state.draft.trim();
      submit.addEventListener('click', () => void createIssue());
      const cancel = button('Cancel', () => {
        state.creating = false;
        state.draft = '';
        render();
      });
      form.append(input, submit, cancel);
      page.append(form);
    }

    if (state.error) {
      const error = el('p', state.error, 'ai-message ai-error');
      error.setAttribute('role', 'alert');
      page.append(error);
    }

    if (state.loading && !snapshot) {
      page.append(el('p', 'Loading issues…', 'ai-message'));
      root.replaceChildren(style, page);
      return;
    }
    if (!statusProperty) {
      page.append(el('p', 'This saved view has no status property binding.', 'ai-message'));
      root.replaceChildren(style, page);
      return;
    }

    const prop = snapshot.properties.find(item => item.subject === statusProperty);
    if (!prop) {
      page.append(el('p', 'The saved issue status property is unavailable.', 'ai-message'));
      root.replaceChildren(style, page);
      return;
    }
    const rows = snapshot.rows ?? [];
    const closedRows = rows.filter(row => isClosed(snapshot, row, statusProperty));
    const openRows = rows.filter(row => !isClosed(snapshot, row, statusProperty));
    const tabs = el('div', undefined, 'ai-tabs');
    tabs.setAttribute('role', 'group');
    tabs.setAttribute('aria-label', 'Issue state');
    for (const [key, title, count, icon] of [
      ['open', 'Open', openRows.length, '◉'],
      ['closed', 'Closed', closedRows.length, '✓'],
    ]) {
      const tab = button(`${icon} ${count} ${title}`, () => { state.filter = key; render(); });
      tab.setAttribute('aria-pressed', String(state.filter === key));
      tabs.append(tab);
    }
    const box = el('div', undefined, 'ai-box');
    box.append(tabs);
    const list = el('ul', undefined, 'ai-list');
    const selected = state.filter === 'open' ? openRows : closedRows;
    const numberProperty = snapshot.properties.find(item =>
      /integer$/i.test(item.datatype ?? '') && /number|\bno\.?$|^#$/i.test(item.shortname ?? ''),
    )?.subject;
    const needle = state.search.trim().toLowerCase();
    const shown = selected.filter(row => {
      if (!needle) return true;
      const title = row.title ?? String(row.props?.[NAME] ?? '');
      const number = numberProperty ? row.props?.[numberProperty] : undefined;

      return title.toLowerCase().includes(needle) ||
        (typeof number === 'number' && `#${number}`.includes(needle.replace(/^#?/, '#')));
    }).sort((a, b) => {
      const at = a.props?.[CREATED_AT];
      const bt = b.props?.[CREATED_AT];
      return (typeof bt === 'number' ? bt : 0) - (typeof at === 'number' ? at : 0);
    });

    const closedTags = closedStatusSubjects(snapshot, statusProperty);
    const options = snapshot.options?.[statusProperty] ?? [];
    const statusDatatypeIsBoolean = /(^|\/)boolean$/i.test(prop.datatype ?? '');
    const openTag = options.find(option => !closedTags.has(option.subject));
    const closedTag = options.find(option => closedTags.has(option.subject));

    if (snapshot.related?.includes('comments') && typeof collection.relatedSummary === 'function') {
      refreshComments(shown.map(row => row.subject));
    }

    for (const row of shown) {
      const closed = isClosed(snapshot, row, statusProperty);
      const item = el('li', undefined, 'ai-row');
      const icon = el('span', closed ? '✓' : '◉', `ai-icon ${closed ? 'ai-icon-closed' : 'ai-icon-open'}`);
      icon.setAttribute('role', 'img');
      icon.setAttribute('aria-label', closed ? 'Closed' : 'Open');
      const body = el('div', undefined, 'ai-body');
      const titleLine = el('div', undefined, 'ai-title-line');
      const title = row.title || String(row.props?.[NAME] ?? 'Untitled issue');
      const link = button(title, () => {
        const action = collection.navigate ?? collection.open;
        if (typeof action === 'function') {
          void Promise.resolve(action.call(collection, row.subject)).catch(showError);
        }
      }, 'ai-title');
      link.setAttribute('aria-label', `Open ${title}`);
      titleLine.append(link);
      const value = row.props?.[statusProperty];
      for (const subject of strings(value)) {
        const option = options.find(candidate => candidate.subject === subject);
        if (!option || subject === openTag?.subject || closedTags.has(subject)) continue;
        titleLine.append(el('span', option.title || 'Status', 'ai-tag'));
      }
      body.append(titleLine);
      const meta = el('div', undefined, 'ai-meta');
      const number = numberProperty ? row.props?.[numberProperty] : undefined;
      if (typeof number === 'number') meta.append(el('span', `#${number}`));
      const opened = timeAgo(row.props?.[CREATED_AT]);
      if (opened) meta.append(el('span', `opened ${opened}`));
      body.append(meta);
      const side = el('div', undefined, 'ai-side');
      const comments = state.commentSummaries[row.subject];
      if (comments?.count > 0) {
        const badge = el('span', undefined, 'ai-comments');
        const label = `${comments.count} ${comments.count === 1 ? 'comment' : 'comments'}`;
        badge.title = comments.hasUnseen ? `${label}, unread` : label;
        badge.setAttribute('role', 'img');
        badge.setAttribute('aria-label', badge.title);
        badge.dataset.testid = 'issue-comment-count';
        badge.dataset.unseen = String(!!comments.hasUnseen);
        const bubble = el('span', undefined, 'ai-comment-icon');
        bubble.setAttribute('aria-hidden', 'true');
        badge.append(bubble, doc.createTextNode(String(comments.count)));
        side.append(badge);
      }
      const rowWritable = writable && row.canWrite !== false;
      if (rowWritable) {
        const canChange = statusDatatypeIsBoolean || (closed ? !!openTag : !!closedTag);
        if (canChange) {
          const toggle = button(closed ? 'Reopen' : 'Close', () => void toggleIssue(row, !closed), 'ai-toggle');
          toggle.setAttribute('aria-label', `${closed ? 'Reopen' : 'Close'} ${title}`);
          side.append(toggle);
        }
      }
      item.append(icon, body, side);
      list.append(item);
    }
    if (!shown.length) {
      const emptyText = needle ? `Nothing matches “${state.search.trim()}”.` : state.filter === 'open' ? 'Nothing open.' : 'Nothing closed.';
      list.append(el('li', emptyText, 'ai-empty'));
    }
    box.append(list);
    page.append(box);
    root.replaceChildren(style, page);

    if (activeKey) {
      const again = [...root.querySelectorAll('[data-key]')].find(node => node.dataset.key === activeKey);
      if (again) {
        again.focus({ preventScroll: true });
        if (selection && 'setSelectionRange' in again) {
          try { again.setSelectionRange(selection[0], selection[1]); } catch { /* not a text input */ }
        }
      }
    }
  };

  async function createIssue() {
    const name = state.draft.trim();
    if (!name || !state.snapshot?.canWrite) return;
    const property = state.snapshot.bindings?.status;
    const prop = state.snapshot.properties.find(item => item.subject === property);
    const options = state.snapshot.options?.[property] ?? [];
    const closedTags = closedStatusSubjects(state.snapshot, property);
    const initial = prop && /(^|\/)boolean$/i.test(prop.datatype ?? '')
      ? false
      : options.find(option => !closedTags.has(option.subject))?.subject;
    const props = { [NAME]: name };
    if (initial !== undefined) props[property] = typeof initial === 'boolean' ? initial : [initial];

    try {
      await collection.create(props);
      state.draft = '';
      state.creating = false;
      state.filter = 'open';
      state.error = '';
      await refresh();
    } catch (error) { showError(error); }
  }

  async function toggleIssue(row, toClosed) {
    const snapshot = state.snapshot;
    const property = snapshot?.bindings?.status;
    const prop = snapshot?.properties.find(item => item.subject === property);
    if (!property || !prop || !snapshot.canWrite || row.canWrite === false) return;
    let value;
    if (/(^|\/)boolean$/i.test(prop.datatype ?? '')) {
      value = toClosed;
    } else {
      const closedTags = closedStatusSubjects(snapshot, property);
      const options = snapshot.options?.[property] ?? [];
      const target = options.find(option => toClosed ? closedTags.has(option.subject) : !closedTags.has(option.subject));
      if (!target) return;
      value = [target.subject];
    }

    try {
      await collection.patch(row.subject, { [property]: value });
      state.error = '';
    } catch (error) { showError(error); }
  }

  function refreshComments(subjects) {
    const scope = JSON.stringify([state.request, subjects]);
    if (scope === state.commentScope) return;
    state.commentScope = scope;
    void (async () => {
      const summaries = Object.create(null);
      // Request only the issues the person is looking at, in bounded batches.
      for (let i = 0; i < subjects.length; i += 32) {
        if (state.stopped || state.commentScope !== scope) return;
        const batch = subjects.slice(i, i + 32);
        const result = await collection.relatedSummary('comments', batch);
        for (const id of batch) summaries[id] = result[id];
      }
      if (state.stopped || state.commentScope !== scope) return;
      state.commentSummaries = summaries;
      render();
    })().catch(() => {
      if (state.stopped || state.commentScope !== scope) return;
      state.commentSummaries = Object.create(null);
      render();
    });
  }

  async function refresh() {
    const request = ++state.request;
    try {
      const snapshot = await collection.snapshot();
      if (state.stopped || request !== state.request) return;
      state.snapshot = snapshot;
      state.loading = false;
      state.error = '';
      render();
    } catch (error) {
      if (state.stopped || request !== state.request) return;
      state.loading = false;
      showError(error);
    }
  }

  const unsubscribe = collection.subscribe(() => void refresh());
  render();
  await refresh();

  // The host may call this hook when disposing the frame. The subscription
  // disposer remains useful even where the host cannot observe view teardown.
  return () => {
    state.stopped = true;
    unsubscribe?.();
  };
}
