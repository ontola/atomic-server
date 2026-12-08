const ATOMIC = 'https://atomicdata.dev/properties/';
const NAME = ATOMIC + 'name';
const SORT_ORDER = ATOMIC + 'sortOrder';
const CREATED_AT = ATOMIC + 'createdAt';
const NO_STATUS = '';

const css = `
.kanban { display:flex; gap:1rem; height:100%; min-height:0; overflow:auto hidden; padding:.75rem; }
.kanban-lane { display:flex; flex-direction:column; flex:1 0 16rem; max-width:20rem; min-height:0; overflow:hidden; border-radius:var(--t-radius,.5rem); background:var(--t-color-bg-1,#f4f4f6); }
.kanban-head { display:flex; align-items:center; gap:.4rem; padding:.55rem .65rem; background:var(--t-color-bg-2,#e7e7ec); }
.kanban-head strong { overflow-wrap:anywhere; }
.kanban-head .kanban-add-head { margin-inline-start:auto; }
.kanban-list { flex:1; min-height:0; display:flex; flex-direction:column; gap:.5rem; overflow:auto; padding:.5rem; border:1px dashed transparent; }
.kanban-list[data-target] { border-color:var(--t-color-main,#695bcc); }
.kanban-card { position:relative; flex:none; padding:.55rem .65rem; border:1px solid var(--t-color-bg-2,#ddd); border-radius:var(--t-radius,.5rem); background:var(--t-color-bg,#fff); cursor:pointer; }
.kanban-card:hover { border-color:var(--t-color-main,#695bcc); }
.kanban-card[data-dragging] { opacity:.45; }
.kanban-card[data-remote] { outline:2px solid var(--presence-color,var(--t-color-main,#695bcc)); outline-offset:-2px; }
.kanban-card[data-remote-dragging] { animation:kanban-pulse .8s alternate infinite; }
@keyframes kanban-pulse { to { opacity:.58; } }
@media (prefers-reduced-motion: reduce) { .kanban-card[data-remote-dragging] { animation:none; } }
.kanban-ghost { position:fixed; z-index:1; pointer-events:none; margin:0; opacity:.92; box-shadow:var(--t-box-shadow-intense,0 .2rem .75rem #0005); }
.kanban-card-head { display:flex; align-items:flex-start; gap:.25rem; }
.kanban-title { flex:1; min-width:0; overflow-wrap:anywhere; font-weight:bold; }
button.kanban-title { text-align:start; padding:0; cursor:text; }
.kanban-card-head textarea { flex:1; min-width:0; resize:vertical; font-weight:bold; }
.kanban button { font-family:inherit; font-size:inherit; border:0; border-radius:var(--t-radius,.5rem); background:none; color:inherit; cursor:pointer; }
.kanban button:hover { background:var(--t-color-bg-2,#e7e7ec); }
.kanban button:disabled { opacity:.5; cursor:default; }
.kanban button:focus-visible, .kanban input:focus-visible, .kanban textarea:focus-visible { outline:2px solid var(--t-color-main,#695bcc); outline-offset:-1px; }
.kanban-grip { touch-action:none; }
.kanban-fields { display:grid; gap:.1rem; margin:.25rem 0 0; color:var(--t-color-text-light,#60606c); font-size:.85em; }
.kanban-field { display:flex; gap:.4rem; }
.kanban-field dt { flex-shrink:0; }
.kanban-field dd { margin:0; min-width:0; overflow-wrap:anywhere; }
.kanban-presence { position:absolute; inset-inline-end:0; inset-block-end:0; padding:0 .25rem; border-radius:var(--t-radius,.5rem); background:var(--t-color-bg-2,#ddd); font-size:.75em; pointer-events:none; }
.kanban-adder { display:flex; flex:none; }
.kanban-adder input { width:100%; font:inherit; color:inherit; background:var(--t-color-bg,#fff); border:1px solid var(--t-color-bg-2,#ddd); border-radius:var(--t-radius,.5rem); padding:.4rem; }
.kanban-add { align-self:stretch; flex:none; text-align:start; padding:.45rem; }
.kanban-message { padding:1rem; }
.kanban-error { position:absolute; z-index:2; inset:.5rem .5rem auto; padding:.55rem .65rem; border-radius:var(--t-radius,.5rem); color:var(--t-color-alert,#a62828); background:var(--t-color-bg,#fff); box-shadow:var(--t-box-shadow-soft,0 .15rem .5rem #0003); }
.kanban-error button { margin-inline-start:.5rem; }
.kanban-live { position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%); }
.kanban[hidden], .kanban [hidden] { display:none; }
`;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;

  return node;
}

function control(text, label, className) {
  const node = element('button', className, text);
  node.type = 'button';
  if (label) {
    node.title = label;
    node.setAttribute('aria-label', label);
  }

  return node;
}

function statusOf(row, groupBy, options) {
  const value = row.props[groupBy];

  return Array.isArray(value)
    ? (value.find(tag => options.has(tag)) ?? NO_STATUS)
    : NO_STATUS;
}

// The same sort axis as the native table and board.
function sortKey(row) {
  const explicit = row?.props[SORT_ORDER];
  if (typeof explicit === 'number') return explicit;
  const created = row?.props[CREATED_AT];

  return typeof created === 'number' ? created : undefined;
}

function orderBetween(previous, next) {
  if (previous !== undefined && next !== undefined) {
    return previous + (next - previous) / 2;
  }
  if (previous !== undefined) return previous + 1;
  if (next !== undefined) return next - 1;

  return Date.now();
}

function preview(value, datatype, labels) {
  if (Array.isArray(value)) {
    return value.map(entry => labels.get(entry) ?? String(entry)).join(', ');
  }
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'number' && String(datatype).endsWith('timestamp')) {
    return new Date(value).toLocaleString();
  }
  if (typeof value === 'object') return JSON.stringify(value);

  return labels.get(value) ?? String(value);
}

export async function view({ root, store }) {
  const collection = store.collection;
  const style = element('style', null, css);
  const board = element('div', 'kanban');
  board.dataset.testid = 'kanban-board';
  board.setAttribute('aria-label', 'Kanban board');
  const message = element('div', 'kanban-message', 'Loading board…');
  const live = element('div', 'kanban-live');
  live.setAttribute('aria-live', 'polite');
  const notice = element('div', 'kanban-error');
  notice.hidden = true;
  const errorText = element('span');
  errorText.setAttribute('role', 'alert');
  const dismiss = control('Dismiss');
  dismiss.addEventListener('click', () => {
    notice.hidden = true;
  });
  notice.append(errorText, dismiss);
  board.hidden = true;
  root.replaceChildren(style, message, board, live, notice);

  let snapshot;
  let groupBy;
  let options = new Map();
  let rows = new Map();
  let buckets = new Map();
  let fields = [];
  let labels = new Map();
  let rowName = 'Row';
  let drag;
  let disposed = false;
  let refreshing = false;
  let invalidated = false;
  let pendingDrop = false;
  const lanes = new Map();
  const cards = new Map();

  function report(error) {
    notice.hidden = false;
    errorText.textContent = error?.message ?? String(error);
  }

  function announcePresence(subject, dragging = false) {
    collection.setPresence?.(subject, dragging)?.catch(() => undefined);
  }

  function open(subject) {
    void collection.open(subject).catch(report);
  }

  function renderPresence(card, subject) {
    const presence = snapshot.presence?.[subject] ?? [];
    const first = presence[0];
    card.node.toggleAttribute('data-remote', !!first);
    card.node.toggleAttribute(
      'data-remote-dragging',
      presence.some(entry => entry.dragging),
    );
    card.node.style.setProperty('--presence-color', first?.color ?? '');
    card.presence.hidden = !first;
    card.presence.textContent = first
      ? [
          first.title ?? 'Collaborator',
          presence.length > 1 ? `+${presence.length - 1}` : '',
        ]
          .filter(Boolean)
          .join(' ')
      : '';
  }

  function editTitle(card, subject) {
    if (card.editor || !rows.get(subject)?.canWrite || drag) return;
    const input = element('textarea');
    input.rows = 1;
    input.setAttribute('aria-label', 'Title');
    input.dataset.testid = 'kanban-card-title-input';
    input.value = card.title.textContent;
    card.editor = input;
    card.title.replaceWith(input);
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);

    function finish(save) {
      if (card.editor !== input) return;
      card.editor = undefined;
      input.replaceWith(card.title);
      const next = input.value.replace(/\s*\n\s*/g, ' ').trim();

      if (!save || !next || next === card.title.textContent) return;
      card.title.textContent = next;
      void collection
        .patch(subject, { [NAME]: next })
        .catch(report)
        .finally(refresh);
    }

    input.addEventListener('blur', () => finish(true));
    input.addEventListener('keydown', event => {
      if (event.key !== 'Enter' && event.key !== 'Escape') return;
      event.preventDefault();
      finish(event.key === 'Enter');
      card.title.focus();
    });
  }

  function getCard(subject) {
    if (cards.has(subject)) return cards.get(subject);
    const node = element('article', 'kanban-card');
    node.dataset.testid = 'kanban-card';
    node.dataset.kanbanCardSubject = subject;
    const head = element('div', 'kanban-card-head');
    const grip = control('⠿', 'Move card', 'kanban-grip');
    const title = control('', null, 'kanban-title');
    title.dataset.testid = 'kanban-card-title';
    const launch = control('↗', 'Open card');
    const values = element('dl', 'kanban-fields');
    const presence = element('span', 'kanban-presence');
    const card = { node, title, grip, values, presence, editor: undefined };
    head.append(grip, title, launch);
    node.append(head, values, presence);
    node.addEventListener('click', event => {
      if (!event.target.closest('button, textarea') && !drag && !pendingDrop)
        open(subject);
    });
    title.addEventListener('click', () => {
      if (rows.get(subject)?.canWrite) editTitle(card, subject);
      else open(subject);
    });
    launch.addEventListener('click', () => open(subject));
    node.addEventListener('pointerenter', () => {
      if (!drag) announcePresence(subject);
    });
    node.addEventListener('pointerleave', () => {
      if (!drag) announcePresence(null);
    });
    node.addEventListener('pointerdown', event => {
      if (
        event.target === grip ||
        (event.pointerType === 'mouse' &&
          !event.target.closest('button, textarea'))
      ) {
        startPointer(event, subject);
      }
    });
    grip.addEventListener('keydown', event => handleDragKey(event, subject));
    cards.set(subject, card);

    return card;
  }

  function renderCard(subject) {
    const row = rows.get(subject);
    const card = getCard(subject);
    card.title.textContent = row.title || row.props[NAME] || subject;
    card.grip.hidden = !row.canWrite;
    card.grip.setAttribute('aria-label', `Move ${card.title.textContent}`);
    const entries = fields.flatMap(field => {
      const value = row.props[field.subject];
      if (value === undefined || value === null || value === '') return [];
      const fieldNode = element('div', 'kanban-field');
      fieldNode.append(
        element('dt', null, field.title || field.shortname),
        element('dd', null, preview(value, field.datatype, labels)),
      );

      return [fieldNode];
    });
    card.values.replaceChildren(...entries);
    card.values.hidden = entries.length === 0;
    renderPresence(card, subject);

    return card.node;
  }

  function getLane(id) {
    if (lanes.has(id)) return lanes.get(id);
    const node = element('section', 'kanban-lane');
    node.dataset.testid = 'kanban-column';
    const head = element('div', 'kanban-head');
    const title = element('strong');
    const count = element('span');
    count.dataset.testid = 'kanban-column-count';
    const mark = element('span', null, '★');
    const addHead = control('+', null, 'kanban-add-head');
    const chooseDefault = control('☆', 'Set as default status');
    const list = element('div', 'kanban-list');
    list.dataset.kanbanColumnId = id;
    list.dataset.testid = 'kanban-column-body';
    const add = control('', null, 'kanban-add');
    const form = element('form', 'kanban-adder');
    const input = element('input');
    input.type = 'text';
    form.hidden = true;
    form.append(input);
    head.append(title, mark, count, addHead, chooseDefault);
    list.append(add, form);
    node.append(head, list);
    let creating = false;

    function startAdding() {
      if (!snapshot.canWrite) return;
      add.hidden = true;
      form.hidden = false;
      input.focus();
    }

    function closeAdder() {
      if (creating) return;
      input.value = '';
      form.hidden = true;
      add.hidden = !snapshot.canWrite;
    }

    async function addCard(keepOpen) {
      const name = input.value.trim();
      if (creating || !snapshot.canWrite || !name) return;
      creating = true;
      input.readOnly = true;
      try {
        await collection.create({ [NAME]: name, [groupBy]: id ? [id] : null });
        input.value = '';
        if (keepOpen) input.focus();
        void refresh();
      } catch (error) {
        report(error);
      } finally {
        creating = false;
        input.readOnly = false;
        if (!keepOpen && !input.value) closeAdder();
      }
    }

    addHead.addEventListener('click', startAdding);
    add.addEventListener('click', startAdding);
    form.addEventListener('submit', event => {
      event.preventDefault();
      void addCard(true);
    });
    input.addEventListener('keydown', event => {
      if (event.isComposing) return;
      if (event.key === 'Enter') {
        event.preventDefault();
        void addCard(true);

        return;
      }

      if (event.key !== 'Escape') return;
      event.preventDefault();
      closeAdder();
      add.focus();
    });
    input.addEventListener('blur', () => {
      if (input.value.trim()) void addCard(false);
      else closeAdder();
    });
    chooseDefault.addEventListener('click', async () => {
      const isDefault = snapshot.defaults?.[groupBy]?.[0] === id;
      chooseDefault.disabled = true;
      try {
        await collection.setDefault(groupBy, isDefault ? null : [id]);
        await refresh();
      } catch (error) {
        report(error);
      } finally {
        chooseDefault.disabled = false;
      }
    });

    const lane = {
      node,
      head,
      title,
      count,
      mark,
      list,
      addHead,
      chooseDefault,
      add,
      form,
      input,
    };
    lanes.set(id, lane);

    return lane;
  }

  function position(node, parent, before) {
    if (node.parentNode !== parent || node.nextSibling !== before) {
      parent.insertBefore(node, before);
    }
  }

  function render(previewBuckets = buckets, refreshCards = true) {
    const ids = [...options.keys()];
    if (drag?.active || previewBuckets.get(NO_STATUS)?.length)
      ids.push(NO_STATUS);
    for (const [id, lane] of lanes) {
      if (!ids.includes(id)) lane.node.remove();
    }
    for (const [subject, card] of cards) {
      if (!rows.has(subject)) {
        card.node.remove();
        cards.delete(subject);
      }
    }

    let nextLane = null;
    for (const id of ids.reverse()) {
      const lane = getLane(id);
      const tag = options.get(id);
      const laneRows = previewBuckets.get(id) ?? [];
      const isDefault = !!id && snapshot.defaults?.[groupBy]?.[0] === id;
      const canSetDefault =
        !!id && snapshot.canWrite && !!collection.setDefault;
      lane.title.textContent = tag?.title ?? 'No status';
      lane.count.textContent = String(laneRows.length);
      lane.mark.hidden = !isDefault || canSetDefault;
      if (!lane.mark.hidden) lane.mark.dataset.testid = 'kanban-column-default';
      else delete lane.mark.dataset.testid;
      lane.mark.title = `New ${rowName.toLowerCase()}s start here`;
      lane.head.style.backgroundColor = tag?.color
        ? `color-mix(in srgb, ${tag.color} 38%, var(--t-color-bg-2, #eee))`
        : '';
      lane.addHead.hidden = !snapshot.canWrite;
      lane.addHead.setAttribute('aria-label', `Add ${rowName.toLowerCase()}`);
      lane.chooseDefault.hidden = !canSetDefault;
      lane.chooseDefault.textContent = isDefault ? '★' : '☆';
      lane.chooseDefault.setAttribute('aria-pressed', String(isDefault));
      lane.chooseDefault.setAttribute(
        'aria-label',
        `Set ${lane.title.textContent} as default status`,
      );
      lane.chooseDefault.title = isDefault
        ? `Clear ${lane.title.textContent} as default status`
        : `Set ${lane.title.textContent} as default status`;
      if (isDefault && canSetDefault)
        lane.chooseDefault.dataset.testid = 'kanban-column-default';
      else delete lane.chooseDefault.dataset.testid;
      if (!snapshot.canWrite) lane.form.hidden = true;
      lane.add.hidden = !snapshot.canWrite || !lane.form.hidden;
      lane.add.textContent = `+ Add ${rowName.toLowerCase()}`;
      lane.input.placeholder = `${rowName} title`;
      lane.input.setAttribute(
        'aria-label',
        `New ${rowName.toLowerCase()} title in ${lane.title.textContent}`,
      );
      lane.list.toggleAttribute(
        'data-target',
        drag?.active === true && drag.target?.lane === id,
      );
      position(lane.node, board, nextLane);
      nextLane = lane.node;

      let nextCard = lane.add;
      for (let index = laneRows.length - 1; index >= 0; index--) {
        const subject = laneRows[index];
        const node = refreshCards ? renderCard(subject) : getCard(subject).node;
        node.toggleAttribute(
          'data-dragging',
          drag?.active === true && drag.subject === subject,
        );
        position(node, lane.list, nextCard);
        nextCard = node;
      }
    }
  }

  function applySnapshot(next) {
    snapshot = next;
    groupBy = next.bindings?.groupBy;
    board.hidden = !groupBy;
    message.hidden = !!groupBy;
    if (!groupBy) {
      message.textContent = 'This board needs a status column.';
      return;
    }

    rowName = next.classTitle || 'Row';
    options = new Map(
      (next.options[groupBy] ?? []).map(tag => [tag.subject, tag]),
    );
    rows = new Map(next.rows.map(row => [row.subject, row]));
    const allFields = new Map(
      next.properties.map(field => [field.subject, field]),
    );
    fields = next.columns
      .filter(subject => subject !== NAME && subject !== groupBy)
      .map(subject => allFields.get(subject))
      .filter(Boolean)
      .slice(0, 3);
    labels = new Map(
      Object.values(next.options)
        .flat()
        .map(tag => [tag.subject, tag.title]),
    );
    buckets = new Map([...options.keys(), NO_STATUS].map(id => [id, []]));
    for (const row of rows.values()) {
      buckets.get(statusOf(row, groupBy, options)).push(row.subject);
    }
    for (const laneRows of buckets.values()) {
      laneRows.sort(
        (a, b) => (sortKey(rows.get(a)) ?? 0) - (sortKey(rows.get(b)) ?? 0),
      );
    }
    render();
  }

  async function refresh() {
    invalidated = true;
    if (refreshing || drag || disposed) return;
    refreshing = true;
    try {
      while (invalidated && !drag && !disposed) {
        invalidated = false;
        const next = await collection.snapshot();
        if (drag) invalidated = true;
        else if (!disposed) applySnapshot(next);
      }
    } catch (error) {
      if (!snapshot)
        message.textContent = error?.message ?? 'Could not load the board.';
      else report(error);
    } finally {
      refreshing = false;
    }
  }

  function startDrag(subject, pointer) {
    if (drag || pendingDrop || !rows.get(subject)?.canWrite) return;
    const lane = statusOf(rows.get(subject), groupBy, options);
    const index = buckets.get(lane).indexOf(subject);
    drag = {
      subject,
      pointer,
      active: false,
      target: { lane, index },
      origin: { lane, index },
      ghost: undefined,
      animation: undefined,
    };
  }

  function withCardAt({ lane, index }) {
    const previewBuckets = new Map(
      Array.from(buckets, ([id, subjects]) => [
        id,
        subjects.filter(subject => subject !== drag.subject),
      ]),
    );
    previewBuckets.get(lane).splice(index, 0, drag.subject);

    return previewBuckets;
  }

  function targetCard(lane, index) {
    if (drag.target.lane === lane && drag.target.index === index) return;
    drag.target = { lane, index };
    render(withCardAt(drag.target), false);
    if (!drag.pointer) {
      cards.get(drag.subject).grip.focus();
      const laneLabel = options.get(lane)?.title ?? 'No status';
      live.textContent = `${laneLabel}, position ${index + 1}`;
    }
  }

  function startPointer(event, subject) {
    if (event.button !== 0 || !event.isPrimary) return;
    const { pointerId, clientX, clientY } = event;
    startDrag(subject, {
      id: pointerId,
      x: clientX,
      y: clientY,
      startX: clientX,
      startY: clientY,
    });
  }

  function activateDrag() {
    drag.active = true;
    announcePresence(drag.subject, true);
    render(withCardAt(drag.target), false);
  }

  function dragPointer(event) {
    const pointer = drag?.pointer;
    if (pointer?.id !== event.pointerId) return;
    pointer.x = event.clientX;
    pointer.y = event.clientY;
    if (!drag.active) {
      if (
        Math.hypot(pointer.x - pointer.startX, pointer.y - pointer.startY) < 6
      )
        return;
      const card = cards.get(drag.subject).node;
      const rect = card.getBoundingClientRect();
      pointer.offsetX = pointer.startX - rect.left;
      pointer.offsetY = pointer.startY - rect.top;
      const ghost = card.cloneNode(true);
      ghost.classList.add('kanban-ghost');
      ghost.removeAttribute('data-testid');
      ghost.removeAttribute('data-kanban-card-subject');
      ghost.setAttribute('aria-hidden', 'true');
      ghost.inert = true;
      ghost.style.width = `${rect.width}px`;
      board.append(ghost);
      drag.ghost = ghost;
      board.setPointerCapture(pointer.id);
      activateDrag();
      drag.animation = requestAnimationFrame(scrollDuringDrag);
    }
    event.preventDefault();
    drag.ghost.style.left = `${pointer.x - pointer.offsetX}px`;
    drag.ghost.style.top = `${pointer.y - pointer.offsetY}px`;
    updatePointerTarget();
  }

  function laneAtPointer() {
    const { x, y } = drag.pointer;
    const underPointer = document
      .elementFromPoint(x, y)
      ?.closest('.kanban-lane');

    return [...lanes.values()].find(lane => lane.node === underPointer);
  }

  function updatePointerTarget() {
    const lane = laneAtPointer();
    if (!lane) return;
    const cardsInLane = Array.from(lane.list.children).filter(
      node =>
        node.dataset.kanbanCardSubject &&
        node.dataset.kanbanCardSubject !== drag.subject,
    );
    let index = 0;
    for (const card of cardsInLane) {
      const rect = card.getBoundingClientRect();
      if (drag.pointer.y < rect.top + rect.height / 2) break;
      index++;
    }
    targetCard(lane.list.dataset.kanbanColumnId, index);
  }

  function scrollDuringDrag() {
    const { x, y } = drag.pointer;
    const rect = board.getBoundingClientRect();
    const edge = 30;
    function edgeScroll(value, start, end) {
      if (value >= start && value < start + edge) return -9;
      if (value <= end && value > end - edge) return 9;

      return 0;
    }
    const lane = laneAtPointer();
    const laneRect = lane?.list.getBoundingClientRect();
    const left = board.scrollLeft;
    const top = lane?.list.scrollTop;
    board.scrollLeft += edgeScroll(x, rect.left, rect.right);
    if (laneRect)
      lane.list.scrollTop += edgeScroll(y, laneRect.top, laneRect.bottom);
    if (left !== board.scrollLeft || top !== lane?.list.scrollTop)
      updatePointerTarget();
    drag.animation = requestAnimationFrame(scrollDuringDrag);
  }

  function finishPointer(event) {
    if (!drag?.pointer || event.pointerId !== drag.pointer.id) return;
    void finishDrag(
      drag.active && event.type === 'pointerup' && !!laneAtPointer(),
    );
  }

  function handleDragKey(event, subject) {
    const { key } = event;
    if (!drag && (key === ' ' || key === 'Enter')) {
      startDrag(subject);
      if (!drag) return;
      event.preventDefault();
      activateDrag();
      live.textContent =
        'Use the arrow keys to move. Press Enter to drop or Escape to cancel.';

      return;
    }
    if (drag?.subject !== subject || drag.pointer) return;
    if (key === 'Escape' || key === ' ' || key === 'Enter') {
      event.preventDefault();
      void finishDrag(key !== 'Escape');

      return;
    }
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(key))
      return;
    event.preventDefault();
    const { lane, index } = drag.target;
    const ids = [...buckets.keys()];
    if (key === 'ArrowLeft' || key === 'ArrowRight') {
      const step = key === 'ArrowLeft' ? -1 : 1;
      const next = ids[ids.indexOf(lane) + step];
      if (next !== undefined) {
        const length = buckets
          .get(next)
          .filter(card => card !== subject).length;
        targetCard(next, Math.min(index, length));
        lanes
          .get(next)
          ?.node.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }

      return;
    }

    const length = buckets.get(lane).filter(card => card !== subject).length;
    const step = key === 'ArrowUp' ? -1 : 1;
    targetCard(lane, Math.max(0, Math.min(length, index + step)));
  }

  async function finishDrag(save) {
    const state = drag;
    const { subject, active, target, origin, ghost, pointer, animation } =
      state;
    const changed =
      target.lane !== origin.lane || target.index !== origin.index;
    const previewBuckets =
      active && save && changed ? withCardAt(target) : null;
    drag = undefined;
    if (animation !== undefined) cancelAnimationFrame(animation);
    ghost?.remove();
    if (pointer && board.hasPointerCapture(pointer.id))
      board.releasePointerCapture(pointer.id);
    // A normal click released before reaching the drag threshold still opens
    // the card. Only an activated drag can consume the synthesized click.
    if (active && pointer) {
      const ignoreClick = event => {
        event.preventDefault();
        event.stopImmediatePropagation();
      };
      board.addEventListener('click', ignoreClick, {
        capture: true,
        once: true,
      });
      window.setTimeout(
        () => board.removeEventListener('click', ignoreClick, true),
        0,
      );
    }
    if (active) {
      announcePresence(null);
      render(previewBuckets ?? buckets, false);
      if (!pointer) cards.get(subject)?.grip.focus();
    }

    if (previewBuckets) {
      pendingDrop = true;
      const neighbors = previewBuckets.get(target.lane);
      const previous = sortKey(rows.get(neighbors[target.index - 1]));
      const next = sortKey(rows.get(neighbors[target.index + 1]));
      const order = orderBetween(previous, next);
      try {
        // Equal sort keys are possible on imported rows. A midpoint ties
        // again, so avoid saving an order that cannot place the card there.
        if (
          previous !== undefined &&
          next !== undefined &&
          !(order > previous && order < next)
        ) {
          throw new Error(
            'These cards have the same order. Move a card to either end of the lane first.',
          );
        }
        await collection.patch(subject, {
          [SORT_ORDER]: order,
          ...(target.lane !== origin.lane
            ? { [groupBy]: target.lane ? [target.lane] : [] }
            : {}),
        });
        live.textContent = 'Card moved.';
      } catch (error) {
        render();
        report(error);
      } finally {
        pendingDrop = false;
      }
    } else if (active && !save) {
      live.textContent = 'Move canceled.';
    }
    void refresh();
  }

  document.addEventListener('pointermove', dragPointer, { passive: false });
  document.addEventListener('pointerup', finishPointer);
  document.addEventListener('pointercancel', finishPointer);
  const onBlur = () => {
    if (drag) void finishDrag(false);
    else announcePresence(null);
  };
  window.addEventListener('blur', onBlur);
  const unsubscribe = collection.subscribe(refresh);
  const dispose = () => {
    disposed = true;
    if (drag?.animation !== undefined) cancelAnimationFrame(drag.animation);
    document.removeEventListener('pointermove', dragPointer);
    document.removeEventListener('pointerup', finishPointer);
    document.removeEventListener('pointercancel', finishPointer);
    window.removeEventListener('blur', onBlur);
    unsubscribe();
  };
  window.addEventListener('pagehide', dispose, { once: true });
  await refresh();
}
