// @wc-ignore-file
// Keep this webview independent of the app bundle. The main window owns
// search and executes picks against its current drive and identity.
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type {
  LauncherPreview,
  LauncherRequest,
  LauncherResults,
} from './launcherProtocol';

const input = document.querySelector('input')!;
const list = document.getElementById('results')!;
const status = document.getElementById('status')!;
const count = document.querySelector('output')!;
const preview = document.getElementById('preview')!;
const previewTitle = document.getElementById('preview-title')!;
const previewType = document.getElementById('preview-type')!;
const previewMeta = document.getElementById('preview-meta')!;
const previewText = document.getElementById('preview-text')!;
const previewItems = document.getElementById('preview-children')!;
let previewId: string | null = null;
let previewRevision = 0;
let selection = 0;
let previewTimer: number | undefined;
let details: LauncherPreview | undefined;
let session = crypto.randomUUID();
let revision = 0;
let rows: LauncherResults['rows'] = [];
let selected = 0;
let chosen: string | undefined;
let picking = false;
let pickError = '';
let retry: number | undefined;

function current(message: LauncherRequest | LauncherResults | LauncherPreview) {
  return message.session === session && message.revision === revision;
}

function select(index: number, scroll = true, userInput = true) {
  if (!rows[index]) return;
  if (userInput) chosen = rows[index].id;
  list
    .querySelector('[aria-selected="true"]')
    ?.setAttribute('aria-selected', 'false');
  selected = index;
  const option = document.getElementById(`option-${index}`)!;
  option.setAttribute('aria-selected', 'true');
  input.setAttribute('aria-activedescendant', option.id);
  if (scroll) option.scrollIntoView({ block: 'nearest' });
  updatePreview(rows[index]);
}

function updatePreview(row?: LauncherResults['rows'][number]) {
  const id = row?.kind === 'result' ? row.id : null;

  if (previewId !== id || (id && previewRevision !== revision)) {
    clearTimeout(previewTimer);
    // Narrowing the query often leaves the same document selected. Keep
    // its excerpt until the updated one arrives, re-highlighting below.
    if (previewId !== id) details = undefined;
    previewId = id;
    previewRevision = revision;
    selection++;
    preview.scrollTop = 0;

    // Let fast key repeats pass without loading every intermediate card.
    if (row) {
      const request = {
        session,
        revision,
        query: input.value,
        preview: id,
        selection,
      };
      previewTimer = window.setTimeout(() => void send(request), 60);
    }
  }

  preview.hidden = !id;
  previewTitle.textContent = id && row ? row.title : '';
  previewType.textContent = details?.type || '';
  previewMeta.textContent = id
    ? [details?.meta, row?.drive]
        .filter(part => part && part !== details?.type)
        .join(' · ')
    : '';
  const text = id ? details?.text || row?.detail || '' : '';
  const query = input.value.trim();
  const start = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1;

  if (start >= 0) {
    const mark = document.createElement('mark');
    mark.textContent = text.slice(start, start + query.length);
    previewText.replaceChildren(
      text.slice(0, start),
      mark,
      text.slice(start + query.length),
    );
  } else {
    previewText.textContent = text;
  }

  previewItems.replaceChildren(
    ...(details?.items ?? []).map(name => {
      const li = document.createElement('li');
      li.textContent = name;

      return li;
    }),
  );
}

function element(className: string, text = '') {
  const node = document.createElement('div');
  node.className = className;
  node.textContent = text;

  return node;
}

function render(result: LauncherResults | LauncherPreview) {
  if (!current(result)) return;

  if ('preview' in result) {
    if (
      !picking &&
      result.preview === previewId &&
      result.selection === selection
    ) {
      details = result;
      updatePreview(rows[selected]);
    }

    return;
  }

  if (picking) {
    // The main window accepts one pick per revision. Refresh before
    // offering a retry, keeping the reason for the failure visible.
    if (result.error) search(result.error);

    return;
  }

  clearTimeout(retry);
  list.inert = false;
  list.removeAttribute('aria-busy');

  for (const [key, value] of Object.entries(result.theme)) {
    document.documentElement.style.setProperty(`--${key}`, value);
  }

  input.placeholder = result.placeholder;
  input.setAttribute('aria-label', result.placeholder);
  status.textContent = pickError || result.error || '';
  // Later hits can arrive while navigating the same query.
  rows = result.rows;
  const fragment = document.createDocumentFragment();
  rows.forEach((row, index) => {
    const heading =
      row.heading ||
      (!input.value.trim() &&
        row.kind === 'result' &&
        rows[index - 1]?.kind !== 'result' &&
        result.recentLabel);
    if (heading) fragment.append(element('heading', heading));
    const option = element(row.kind);
    option.id = `option-${index}`;
    option.dataset.index = String(index);
    if (row.kind === 'place')
      option.dataset.testid = `palette-action-${row.id.slice(6)}`;
    option.setAttribute('role', 'option');
    option.setAttribute('aria-selected', 'false');
    const label = element('label');
    label.append(element('title', row.title));
    if (row.detail) label.append(element('detail', row.detail));
    option.append(element('icon', row.icon), label);
    if (row.drive) option.append(element('drive', row.drive));

    option.onclick = () => {
      if (current(result) && option.isConnected) pick(row.id);
    };

    option.onpointermove = event => {
      if (event.pointerType === 'mouse' && index !== selected)
        select(index, false);
    };

    fragment.append(option);
  });
  list.replaceChildren(fragment);
  input.setAttribute('aria-expanded', String(rows.length > 0));
  input.removeAttribute('aria-activedescendant');
  count.textContent = rows.length
    ? `${rows.length} result${rows.length === 1 ? '' : 's'}`
    : '';
  if (!rows.length) updatePreview();
  select(
    Math.max(
      0,
      rows.findIndex(row => row.id === chosen),
    ),
    true,
    false,
  );
}

const listening = listen<LauncherResults | LauncherPreview>(
  'atomic-launcher-results',
  event => render(event.payload),
  { target: 'launcher' },
);

async function send(request: LauncherRequest, attempt = 0) {
  try {
    await listening;
    if (!current(request)) return;

    // On a very early shortcut the main window may still be mounting.
    // Retry only lookups. A pick must never execute twice.
    if (!request.pick && request.preview === undefined && attempt < 10) {
      retry = window.setTimeout(() => {
        if (!document.hidden) void send(request, attempt + 1);
      }, 500);
    } else if (attempt === 10) {
      status.textContent = 'Could not reach the main window.';
    }

    await invoke('launcher_request', { request });
  } catch {
    if (!current(request)) return;
    const message = 'Could not reach the main window.';
    if (request.pick) search(message);
    else status.textContent = message;
  }
}

function pick(id?: string) {
  if (!id || picking) return;
  clearTimeout(retry);
  clearTimeout(previewTimer);
  picking = true;
  void send({ session, revision, query: input.value, pick: id });
}

function search(error = '') {
  clearTimeout(retry);
  clearTimeout(previewTimer);
  revision++;
  picking = false;
  pickError = error;
  selected = 0;
  chosen = undefined;
  rows = [];
  // Keep the last frame in place while typing, but never activate its
  // items or accept a preview from an earlier revision.
  list.inert = true;
  list.setAttribute('aria-busy', 'true');

  if (!input.value.trim() || error) {
    updatePreview();
    list.replaceChildren();
    count.textContent = '';
  }

  status.textContent = error;
  input.removeAttribute('aria-activedescendant');
  input.setAttribute('aria-expanded', 'false');
  void send({ session, revision, query: input.value });
}

function hide() {
  clearTimeout(retry);
  updatePreview();
  revision++;
  void invoke('launcher_hide');
}

document.querySelector('button')!.onclick = hide;
list.onmousedown = event => event.preventDefault();
input.oninput = () => search();

document.onkeydown = event => {
  if (event.isComposing) return;

  if (event.key === 'Escape') {
    event.preventDefault();
    hide();
  } else if (event.target === input) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      select(selected + (event.key === 'ArrowDown' ? 1 : -1));
    } else if (event.key === 'Enter' && !event.repeat) {
      event.preventDefault();
      pick(event.shiftKey ? 'ai' : rows[selected]?.id);
    }
  }
};

window.addEventListener('atomic-launcher-show', () => {
  session = crypto.randomUUID();
  revision = 0;
  input.value = '';
  input.focus();
  search();
});
input.focus();
search();
