/**
 * A dashboard lays out the blocks belonging to its saved Dashboard resource.
 * The host provides the resource operations and embeds Atomic block contents
 * into the rectangles declared by this view.
 */
const kinds = [
  ['stat', 'Number'],
  ['chart', 'Chart'],
  ['create', 'Button'],
  ['view', 'Table'],
  ['text', 'Text'],
];
const widths = [
  [3, 'Quarter'],
  [4, 'Third'],
  [6, 'Half'],
  [8, 'Two thirds'],
  [12, 'Full width'],
];

const css = `
  .atomic-dashboard {
    --edge: color-mix(in srgb, CanvasText 18%, transparent);
    background: Canvas;
    color: CanvasText;
    font: 14px/1.45 system-ui, sans-serif;
    height: 100%;
    overflow: auto;
  }
  .atomic-dashboard * { box-sizing: border-box; }
  .ad-page { display: grid; gap: .75rem; padding: 1rem; }
  .ad-header, .ad-controls, .ad-actions { display: flex; gap: .45rem; align-items: center; flex-wrap: wrap; }
  .ad-header { justify-content: space-between; }
  .ad-header h1 { margin: 0; font-size: 1.65rem; line-height: 1.25; overflow-wrap: anywhere; }
  .ad-title { display: flex; align-items: center; gap: .55rem; flex-wrap: wrap; }
  .ad-title input { max-width: 100%; }
  .atomic-dashboard :is(button,input,select) {
    font: inherit; color: inherit; border: 1px solid var(--edge);
    background: Canvas; border-radius: .4rem; padding: .35rem .55rem;
  }
  .atomic-dashboard button { cursor: pointer; }
  .atomic-dashboard button:hover { background: color-mix(in srgb, CanvasText 7%, Canvas); }
  .atomic-dashboard button:disabled { opacity: .5; cursor: default; }
  .atomic-dashboard :focus-visible { outline: 2px solid Highlight; outline-offset: 2px; }
  .ad-grid {
    display: grid;
    grid-template-columns: repeat(12, minmax(0, 1fr));
    grid-auto-rows: minmax(7rem, auto);
    gap: .7rem;
  }
  .ad-block { display: flex; flex-direction: column; min-width: 0; gap: .35rem; }
  .ad-placeholder {
    flex: 1; background: color-mix(in srgb, CanvasText 4%, Canvas);
    border: 1px solid var(--edge); border-radius: .55rem;
  }
  .ad-controls { justify-content: space-between; }
  .ad-label { min-width: 0; overflow-wrap: anywhere; font-weight: 600; }
  .ad-actions { margin-inline-start: auto; }
  .ad-message { margin: 0; color: color-mix(in srgb, CanvasText 70%, Canvas); }
  .ad-error { margin: 0; color: #b3261e; }
  @media (max-width: 48rem) {
    .ad-grid { grid-template-columns: minmax(0, 1fr); grid-auto-rows: auto; }
    .ad-block { grid-column: 1 !important; grid-row: auto !important; }
    .ad-placeholder { min-height: var(--block-height); }
  }
`;

function slotRect(element, subject) {
  const { left, top, width, height } = element.getBoundingClientRect();

  return {
    subject,
    x: Math.round(left),
    y: Math.round(top),
    width: Math.round(width),
    height: Math.round(height),
  };
}

export async function view({ root, store }) {
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  const collection = store.collection;
  if (!collection?.dashboard || !win) {
    root.textContent = 'This host does not support dashboards.';
    return;
  }

  const style = doc.createElement('style');
  style.textContent = css;
  doc.head.append(style);
  root.classList.add('atomic-dashboard');

  let dashboard;
  let snapshotKey;
  let error;
  let rename;
  let busy = false;
  let loaded = false;
  let disposed = false;
  let refreshRevision = 0;
  let scheduledSlots = 0;
  let sentSlots;
  const anchors = new Map();

  const make = (tag, text, className) => {
    const element = doc.createElement(tag);
    if (text !== undefined) element.textContent = text;
    if (className) element.className = className;

    return element;
  };

  function button(label, handler, accessibleLabel = label) {
    const element = make('button', label);
    element.type = 'button';
    element.setAttribute('aria-label', accessibleLabel);
    element.addEventListener('click', handler);

    return element;
  }

  function publishSlots() {
    if (disposed || scheduledSlots) return;

    scheduledSlots = win.requestAnimationFrame(() => {
      scheduledSlots = 0;
      const slots = [...anchors]
        .map(([subject, element]) => slotRect(element, subject))
        .filter(rect =>
          rect.width > 0 &&
          rect.height > 0 &&
          rect.x + rect.width > 0 &&
          rect.y + rect.height > 0 &&
          rect.x < root.clientWidth &&
          rect.y < root.clientHeight,
        );
      const key = JSON.stringify(slots);
      if (key === sentSlots) return;

      sentSlots = key;
      void collection.dashboard('slots', { slots }).catch(issue => {
        if (disposed || error) return;
        error = issue.message;
        render();
      });
    });
  }

  const resize = new win.ResizeObserver(publishSlots);

  function render() {
    const focused = doc.activeElement;
    const focusKey = root.contains(focused) ? focused.dataset?.focusKey : undefined;
    const selection = typeof focused?.selectionStart === 'number'
      ? [focused.selectionStart, focused.selectionEnd]
      : undefined;
    const scrollTop = root.scrollTop;
    for (const element of anchors.values()) resize.unobserve(element);
    anchors.clear();
    const page = make('main', undefined, 'ad-page');
    root.replaceChildren(page);
    if (error) {
      const alert = make('p', error, 'ad-error');
      alert.setAttribute('role', 'alert');
      page.append(alert);
    }
    if (!dashboard) {
      page.append(make('p', loaded ? 'This view has no dashboard yet.' : 'Loading dashboard…', 'ad-message'));
      publishSlots();
      return;
    }

    const header = make('header', undefined, 'ad-header');
    const title = make('div', undefined, 'ad-title');
    header.append(title);
    if (rename !== undefined) {
      const field = make('input');
      field.value = rename;
      field.dataset.focusKey = 'rename';
      field.maxLength = 200;
      field.setAttribute('aria-label', 'Dashboard name');
      field.addEventListener('input', () => { rename = field.value; });
      const save = () => {
        const name = rename.trim();
        if (!name) return;
        void apply('rename', { name }, () => { rename = undefined; });
      };
      field.addEventListener('keydown', event => {
        if (event.key === 'Enter') {
          event.preventDefault();
          save();
        } else if (event.key === 'Escape') {
          event.preventDefault();
          rename = undefined;
          render();
        }
      });
      const cancel = button('Cancel', () => {
        rename = undefined;
        render();
      });
      const saveButton = button('Save', save);
      saveButton.disabled = busy;
      title.append(field, saveButton, cancel);
    } else {
      title.append(make('h1', dashboard.title || 'Dashboard'));
      if (dashboard.canWrite) {
        const edit = button('Rename', () => {
          rename = dashboard.title ?? '';
          render();
          root.querySelector('[data-focus-key="rename"]')?.focus();
        });
        edit.disabled = busy;
        title.append(edit);
      }
    }

    const actions = make('div', undefined, 'ad-actions');
    const open = button('Open dashboard', () => void apply('open'));
    open.disabled = busy;
    actions.append(open);
    if (dashboard.canWrite) {
      const add = make('select');
      add.setAttribute('aria-label', 'Add block');
      add.disabled = busy;
      add.append(new win.Option('Add block', ''));
      for (const [kind, label] of kinds) add.append(new win.Option(label, kind));
      add.addEventListener('change', () => {
        const kind = add.value;
        if (kind) void apply('add', { kind });
        add.value = '';
      });
      actions.append(add);
    }
    header.append(actions);
    page.append(header);

    const blocks = dashboard.blocks ?? [];
    if (!blocks.length) {
      page.append(make('p', dashboard.canWrite
        ? 'Nothing here yet. Add a number, a chart, a button or a table.'
        : 'This dashboard has no blocks yet.', 'ad-message'));
    } else {
      const grid = make('div', undefined, 'ad-grid');
      grid.dataset.testid = 'dashboard-grid';
      for (const [index, block] of blocks.entries()) {
        const tile = make('section', undefined, 'ad-block');
        tile.dataset.testid = 'dashboard-block';
        const label = block.title || kinds.find(([kind]) => kind === block.kind)?.[1] || 'Block';
        tile.setAttribute('aria-label', label);
        const rowSpan = Math.max(1, Math.min(12, Math.round(block.h) || 1));
        tile.style.gridColumn = `span ${Math.max(1, Math.min(12, Math.round(block.w) || 12))}`;
        tile.style.gridRow = `span ${rowSpan}`;
        if (dashboard.canWrite) {
          const controls = make('div', undefined, 'ad-controls');
          controls.append(make('span', label, 'ad-label'));
          const blockActions = make('select');
          blockActions.disabled = busy;
          blockActions.setAttribute('aria-label', `Options for ${label}`);
          blockActions.append(new win.Option('Block options', ''), new win.Option('Configure', 'configure'));
          const sizeOptions = doc.createElement('optgroup');
          sizeOptions.label = 'Width';
          for (const [width, name] of widths) {
            sizeOptions.append(new win.Option(block.w === width ? `${name} (current)` : name, `width:${width}`));
          }
          blockActions.append(sizeOptions);
          if (index > 0) blockActions.append(new win.Option('Move earlier', 'earlier'));
          if (index + 1 < blocks.length) blockActions.append(new win.Option('Move later', 'later'));
          blockActions.append(new win.Option('Remove', 'remove'));
          blockActions.addEventListener('change', () => {
            const action = blockActions.value;
            blockActions.value = '';
            const subject = block.subject;
            if (action.startsWith('width:')) {
              void apply('resize', { subject, w: Number(action.slice(6)) });
            } else if (action === 'earlier' || action === 'later') {
              void apply('move', { subject, direction: action === 'earlier' ? -1 : 1 });
            } else if (action === 'configure' || action === 'remove') {
              void apply(action, { subject });
            }
          });
          controls.append(blockActions);
          tile.append(controls);
        }
        const placeholder = make('div', undefined, 'ad-placeholder');
        placeholder.setAttribute('aria-hidden', 'true');
        placeholder.style.setProperty('--block-height', `${rowSpan * 7}rem`);
        tile.append(placeholder);
        grid.append(tile);
        anchors.set(block.subject, placeholder);
        resize.observe(placeholder);
      }
      page.append(grid);
    }

    root.scrollTop = scrollTop;
    if (focusKey === 'rename') {
      const field = root.querySelector('[data-focus-key="rename"]');
      field?.focus({ preventScroll: true });
      if (selection) field?.setSelectionRange(...selection);
    }
    publishSlots();
  }

  async function refresh() {
    const revision = ++refreshRevision;
    try {
      const result = await collection.snapshot();
      if (disposed || revision !== refreshRevision) return;
      const latest = result?.config?.dashboard;
      const key = JSON.stringify(latest);
      if (loaded && key === snapshotKey && !error) return;

      snapshotKey = key;
      dashboard = latest;
      error = undefined;
    } catch (issue) {
      if (disposed || revision !== refreshRevision) return;
      error = issue.message;
    }
    loaded = true;
    render();
  }

  async function apply(action, args = {}, done) {
    if (busy) return;

    busy = true;
    error = undefined;
    render();
    try {
      await collection.dashboard(action, args);
      done?.();
      if (action !== 'open' && action !== 'configure') await refresh();
    } catch (issue) {
      error = issue.message;
    } finally {
      busy = false;
      if (!disposed) render();
    }
  }

  resize.observe(root);
  root.addEventListener('scroll', publishSlots, { passive: true });
  const unsubscribe = collection.subscribe(() => void refresh());
  win.addEventListener('pagehide', () => {
    disposed = true;
    unsubscribe();
    resize.disconnect();
    win.cancelAnimationFrame(scheduledSlots);
    root.removeEventListener('scroll', publishSlots);
  }, { once: true });
  render();
  await refresh();
}
