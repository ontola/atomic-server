// @wc-ignore-file
// Check-in at the door: find a guest by name and tap to say they arrived.
const P = 'https://atomicdata.dev/properties/';
/** How often to look for new guests and for check-ins from another device. */
const REFRESH_MS = 5000;
const PAGE = 100;

const TEXT = {
  en: {
    loading: 'Loading the guests…',
    failedLoad: 'The guest list could not be loaded.',
    retry: 'Try again',
    failedSave: name =>
      `${name} was not saved. You may only be able to read this list.`,
    // After the number of people who are here.
    counter: all => `of ${all} people arrived`,
    search: 'Search by name',
    empty: 'There are no guests yet. Add them to the Guests table.',
    noMatch: text => `No guest matches “${text}”.`,
    checkIn: 'Check in',
    here: 'Arrived',
    people: n => `${n} people`,
    noAnswer: 'No answer yet',
    noName: 'No name',
  },
  nl: {
    loading: 'Gasten laden…',
    failedLoad: 'De gastenlijst kon niet worden geladen.',
    retry: 'Probeer opnieuw',
    failedSave: name =>
      `${name} is niet opgeslagen. Misschien mag je deze lijst alleen lezen.`,
    counter: all => `van ${all} personen binnen`,
    search: 'Zoek op naam',
    empty: 'Er zijn nog geen gasten. Voeg ze toe aan de tabel Gasten.',
    noMatch: text => `Geen gast gevonden voor “${text}”.`,
    checkIn: 'Inchecken',
    here: 'Binnen',
    people: n => `${n} personen`,
    noAnswer: 'Nog geen antwoord',
    noName: 'Zonder naam',
  },
  de: {
    loading: 'Gäste werden geladen…',
    failedLoad: 'Die Gästeliste konnte nicht geladen werden.',
    retry: 'Erneut versuchen',
    failedSave: name =>
      `${name} wurde nicht gespeichert. Vielleicht darfst du diese Liste nur lesen.`,
    counter: all => `von ${all} Personen da`,
    search: 'Nach Name suchen',
    empty: 'Es gibt noch keine Gäste. Füge sie in der Tabelle Gäste hinzu.',
    noMatch: text => `Kein Gast für „${text}“ gefunden.`,
    checkIn: 'Einchecken',
    here: 'Da',
    people: n => `${n} Personen`,
    noAnswer: 'Noch keine Antwort',
    noName: 'Ohne Namen',
  },
  es: {
    loading: 'Cargando los invitados…',
    failedLoad: 'No se pudo cargar la lista de invitados.',
    retry: 'Volver a intentar',
    failedSave: name =>
      `No se guardó a ${name}. Quizá solo puedas leer esta lista.`,
    counter: all => `de ${all} personas han llegado`,
    search: 'Buscar por nombre',
    empty: 'Todavía no hay invitados. Añádelos a la tabla Invitados.',
    noMatch: text => `Ningún invitado coincide con «${text}».`,
    checkIn: 'Registrar',
    here: 'Ha llegado',
    people: n => `${n} personas`,
    noAnswer: 'Sin respuesta todavía',
    noName: 'Sin nombre',
  },
  fr: {
    loading: 'Chargement des invités…',
    failedLoad: "La liste des invités n'a pas pu être chargée.",
    retry: 'Réessayer',
    failedSave: name =>
      `${name} n'a pas été enregistré. Vous pouvez peut-être seulement lire cette liste.`,
    counter: all => `personnes arrivées sur ${all}`,
    search: 'Rechercher par nom',
    empty: "Il n'y a pas encore d'invités. Ajoutez-les au tableau Invités.",
    noMatch: text => `Aucun invité ne correspond à « ${text} ».`,
    checkIn: 'Pointer',
    here: 'Arrivé',
    people: n => `${n} personnes`,
    noAnswer: 'Pas encore de réponse',
    noName: 'Sans nom',
  },
  id: {
    loading: 'Memuat tamu…',
    failedLoad: 'Daftar tamu tidak dapat dimuat.',
    retry: 'Coba lagi',
    failedSave: name =>
      `${name} tidak tersimpan. Mungkin Anda hanya dapat membaca daftar ini.`,
    counter: all => `dari ${all} orang sudah tiba`,
    search: 'Cari berdasarkan nama',
    empty: 'Belum ada tamu. Tambahkan di tabel Tamu.',
    noMatch: text => `Tidak ada tamu yang cocok dengan “${text}”.`,
    checkIn: 'Check-in',
    here: 'Sudah tiba',
    people: n => `${n} orang`,
    noAnswer: 'Belum ada jawaban',
    noName: 'Tanpa nama',
  },
};

const CSS = `
.ci{max-width:44rem;margin:0 auto;padding:var(--t-size-4);display:flex;flex-direction:column;gap:var(--t-size-4);
  font-family:var(--t-font-family);color:var(--t-color-text)}
.ci :focus-visible{outline:2px solid var(--t-color-main);outline-offset:2px}
.ci-count{display:flex;align-items:baseline;gap:var(--t-size-2)}
.ci-count b{font-size:2.6rem;line-height:1;font-weight:600;font-variant-numeric:tabular-nums}
.ci-count span,.ci-more,.ci-note{color:var(--t-color-text-light)}
.ci-search{font:inherit;font-size:1.1rem;width:100%;min-height:3.25rem;padding:0 var(--t-size-4);
  color:inherit;background:var(--t-color-bg);border:1px solid var(--t-color-bg-2);border-radius:var(--t-radius)}
.ci-error{position:sticky;top:var(--t-size-2);margin:0;padding:var(--t-size-3) var(--t-size-4);background:var(--t-color-bg);
  border:1px solid var(--t-color-alert);border-radius:var(--t-radius)}
.ci-error:empty{display:none}
.ci-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:var(--t-size-2)}
.ci-guest{font:inherit;text-align:start;color:inherit;width:100%;min-height:4rem;padding:var(--t-size-3) var(--t-size-4);
  display:flex;align-items:center;gap:var(--t-size-4);cursor:pointer;touch-action:manipulation;
  background:var(--t-color-bg-1);border:0;border-radius:var(--t-radius)}
.ci-guest:hover{background:var(--t-color-bg-2)}
.ci-guest[aria-busy=true]{opacity:.6}
.ci-who{flex:1;min-width:0}
.ci-name{display:block;font-size:1.1rem;font-weight:600;overflow-wrap:anywhere}
.ci-more{display:block;font-size:.9rem;overflow-wrap:anywhere}
.ci-state{flex:none;font-weight:600;color:var(--t-color-main)}
.ci-guest[aria-pressed=true] .ci-state{color:var(--t-color-success)}
.ci-guest[aria-pressed=true] .ci-name{font-weight:400}
.ci-note{margin:0;padding:var(--t-size-4) 0}
.ci-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}`;

const el = (tag, cls, ...kids) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  node.append(...kids.filter(Boolean));

  return node;
};

/** Lowercase and without accents, so "zoe" finds "Zoë". */
const plain = text =>
  text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .trim();

export async function view({ root, store }) {
  const { locale = 'en' } = await store.ui.environment().catch(() => ({}));
  const t = TEXT[locale.slice(0, 2)] ?? TEXT.en;
  document.documentElement.lang = t === TEXT.en ? 'en' : locale;

  let source;
  let column;
  let guests = [];
  /** Option subject → the option, so an answer can be shown and recognised. */
  const options = new Map();
  /** Guests being saved: subject → whether they will be checked in. */
  const saving = new Map();
  /** Goes up with every save, so a list read before one is not shown after it. */
  let writes = 0;

  const count = el('b');
  const total = el('span');
  // Read out as one sentence instead of two loose numbers.
  const spoken = el('p', 'ci-sr');
  spoken.setAttribute('role', 'status');
  const counter = el('div', 'ci-count', count, total);
  counter.setAttribute('aria-hidden', 'true');
  const search = el('input', 'ci-search');
  search.type = 'search';
  search.placeholder = t.search;
  search.setAttribute('aria-label', t.search);
  search.autocomplete = 'off';
  search.enterKeyHint = 'search';
  // The next guest is another name: typing replaces the last one.
  search.onfocus = () => search.select();
  search.oninput = () => draw();
  const error = el('p', 'ci-error');
  error.setAttribute('role', 'alert');
  const list = el('ul', 'ci-list');
  const note = el('p', 'ci-note');
  note.setAttribute('role', 'status');
  const page = el('div', 'ci');
  const show = (...kids) => page.replaceChildren(...kids);
  root.replaceChildren(el('style', '', CSS), page);

  const isHere = guest =>
    saving.get(guest.subject) ?? guest.get(column['checked-in']) === true;
  const size = guest => Math.max(1, guest.get(column['party-size']) || 1);
  const answer = guest => options.get(guest.get(column.rsvp)?.[0]);
  const nameOf = guest => guest.get(`${P}name`) || t.noName;
  const people = some => some.reduce((sum, guest) => sum + size(guest), 0);

  /** The guests as they are now, by name. */
  async function read() {
    const rows = await store.getRows(source);
    const unknown = [
      ...new Set(rows.flatMap(row => row.get(column.rsvp) ?? [])),
    ].filter(subject => !options.has(subject));

    for (const option of await store.getMany(unknown.slice(0, PAGE))) {
      if (!option.error)
        options.set(option.subject, {
          key: option.get(`${P}shortname`),
          name: option.get(`${P}name`) ?? option.title,
        });
    }

    return rows.sort((a, b) => nameOf(a).localeCompare(nameOf(b), locale));
  }

  async function toggle(guest) {
    if (saving.has(guest.subject)) return;
    const arrived = !isHere(guest);
    saving.set(guest.subject, arrived);
    writes++;
    error.textContent = '';
    draw();

    try {
      // Read again: the copy on screen may be a few seconds old.
      const fresh = await store.getResource(guest.subject);
      await fresh.set(column['checked-in'], arrived).save();
      guest.set(column['checked-in'], arrived);
    } catch (e) {
      console.error(e);
      error.textContent = t.failedSave(nameOf(guest));
    }

    saving.delete(guest.subject);
    draw();
  }

  function item(guest) {
    const here = isHere(guest);
    const rsvp = answer(guest);
    const more = [
      size(guest) > 1 && t.people(size(guest)),
      rsvp?.key !== 'yes' && (rsvp?.name ?? t.noAnswer),
      guest.get(column['dietary-needs']),
    ].filter(Boolean);
    const state = el('span', 'ci-state', here ? `✓ ${t.here}` : t.checkIn);
    // `aria-pressed` says it already.
    state.setAttribute('aria-hidden', 'true');
    const button = el(
      'button',
      'ci-guest',
      el(
        'span',
        'ci-who',
        el('span', 'ci-name', nameOf(guest)),
        // A space, or the name and this are read out as one word.
        more.length > 0 && ' ',
        more.length > 0 && el('span', 'ci-more', more.join(' · ')),
      ),
      state,
    );
    button.type = 'button';
    button.dataset.atomicSubject = guest.subject;
    button.setAttribute('aria-pressed', String(here));
    button.setAttribute('aria-label', [nameOf(guest), ...more].join(', '));
    button.title = here ? t.here : t.checkIn;
    button.setAttribute('aria-busy', String(saving.has(guest.subject)));
    button.onclick = () => toggle(guest);

    return el('li', '', button);
  }

  function draw() {
    const here = guests.filter(isHere);
    // Whoever arrived was expected after all, whatever they answered.
    const expected = guests.filter(
      guest => isHere(guest) || answer(guest)?.key === 'yes',
    );
    count.textContent = people(here);
    total.textContent = t.counter(people(expected));
    const sentence = `${count.textContent} ${total.textContent}`;
    if (spoken.textContent !== sentence) spoken.textContent = sentence;

    const words = plain(search.value).split(/\s+/).filter(Boolean);
    const found = guests.filter(guest =>
      words.every(word => plain(nameOf(guest)).includes(word)),
    );
    // Redrawing must not take the keyboard's place in the list away.
    const focused = document.activeElement?.dataset?.atomicSubject;
    list.replaceChildren(...found.map(item));

    if (focused)
      [...list.querySelectorAll('button')]
        .find(button => button.dataset.atomicSubject === focused)
        ?.focus({ preventScroll: true });

    const message =
      guests.length === 0
        ? t.empty
        : found.length === 0
          ? t.noMatch(search.value.trim())
          : '';
    if (note.textContent !== message) note.textContent = message;
    note.hidden = !message;
  }

  /** What is on screen, to leave it alone when nothing changed. */
  const snapshot = some =>
    JSON.stringify(
      some.map(guest => [
        guest.subject,
        nameOf(guest),
        size(guest),
        guest.get(column.rsvp),
        guest.get(column['dietary-needs']),
        isHere(guest),
      ]),
    );

  let refreshing = false;

  async function refresh() {
    // An answer on its way would be drawn over by the older value.
    if (refreshing || saving.size > 0 || document.hidden) return;
    refreshing = true;

    try {
      const started = writes;
      const next = await read();

      if (started === writes && snapshot(next) !== snapshot(guests)) {
        guests = next;
        draw();
      }
    } catch (e) {
      // Keep the list that is there: the door has to go on without a connection.
      console.error(e);
    }

    refreshing = false;
  }

  async function start() {
    note.textContent = t.loading;
    note.hidden = false;
    show(note);

    try {
      source = (await store.getData()).tables.guests;
      column = await store.getColumns(source.rowClass);
      if (!column['checked-in']) throw new Error('No column "checked-in"');
      guests = await read();
    } catch (e) {
      console.error(e);
      note.textContent = t.failedLoad;
      const retry = el('button', 'atomic-button', t.retry);
      retry.type = 'button';
      retry.onclick = start;
      show(note, retry);

      return;
    }

    show(counter, spoken, search, error, note, list);
    draw();
    store.subscribe(source.table, refresh);
    setInterval(refresh, REFRESH_MS);
  }

  await start();
}
