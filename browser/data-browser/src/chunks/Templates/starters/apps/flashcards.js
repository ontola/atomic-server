// @wc-ignore-file
// Flashcards: shows the cards that are due, one at a time. How well you knew
// the answer decides when the card comes back.
const P = 'https://atomicdata.dev/properties/';
const NAME = `${P}name`;
const COLUMNS = ['answer', 'course', 'next-review', 'interval'];
const GRADES = ['again', 'good', 'easy'];
const PAGE = 100;
const MAX_INTERVAL = 365;

const TEXT = {
  en: {
    loading: 'Loading your cards…',
    due: n => (n === 1 ? '1 card to review' : `${n} cards to review`),
    course: 'Course',
    all: 'All courses',
    show: 'Show answer',
    noAnswer: 'This card has no answer yet.',
    again: 'Again',
    good: 'Good',
    easy: 'Easy',
    days: n => (n === 0 ? 'today' : n === 1 ? '1 day' : `${n} days`),
    done: 'Done for today',
    next: date => `Next card: ${date}`,
    empty: 'No cards yet',
    addHint:
      'Add a row to the cards table: the question is its name, the answer goes in the Answer column.',
    open: 'Open the cards table',
    failed: reason => `Your answer was not saved. ${reason}`,
    // The server names the missing right in words nobody has to know.
    readOnly: 'You can only view this, not change it.',
    loadFailed: reason => `Your cards could not be loaded. ${reason}`,
    missing: names => `This app cannot find: ${names}.`,
  },
  nl: {
    loading: 'Je kaarten worden geladen…',
    due: n => (n === 1 ? '1 kaart te oefenen' : `${n} kaarten te oefenen`),
    course: 'Vak',
    all: 'Alle vakken',
    show: 'Toon antwoord',
    noAnswer: 'Deze kaart heeft nog geen antwoord.',
    again: 'Opnieuw',
    good: 'Goed',
    easy: 'Makkelijk',
    days: n => (n === 0 ? 'vandaag' : n === 1 ? '1 dag' : `${n} dagen`),
    done: 'Klaar voor vandaag',
    next: date => `Volgende kaart: ${date}`,
    empty: 'Nog geen kaarten',
    addHint:
      'Voeg een rij toe aan de tabel met kaarten: de vraag is de naam, het antwoord komt in de kolom Antwoord.',
    open: 'Open de tabel met kaarten',
    failed: reason => `Je antwoord is niet opgeslagen. ${reason}`,
    readOnly: 'Je kunt dit alleen bekijken, niet wijzigen.',
    loadFailed: reason => `Je kaarten konden niet worden geladen. ${reason}`,
    missing: names => `Deze app kan dit niet vinden: ${names}.`,
  },
  de: {
    loading: 'Deine Karten werden geladen…',
    due: n => (n === 1 ? '1 Karte zu üben' : `${n} Karten zu üben`),
    course: 'Kurs',
    all: 'Alle Kurse',
    show: 'Antwort zeigen',
    noAnswer: 'Diese Karte hat noch keine Antwort.',
    again: 'Nochmal',
    good: 'Gut',
    easy: 'Leicht',
    days: n => (n === 0 ? 'heute' : n === 1 ? '1 Tag' : `${n} Tage`),
    done: 'Fertig für heute',
    next: date => `Nächste Karte: ${date}`,
    empty: 'Noch keine Karten',
    addHint:
      'Füge der Kartentabelle eine Zeile hinzu: Die Frage ist der Name, die Antwort kommt in die Spalte Antwort.',
    open: 'Kartentabelle öffnen',
    failed: reason => `Deine Antwort wurde nicht gespeichert. ${reason}`,
    readOnly: 'Du kannst dies nur ansehen, nicht ändern.',
    loadFailed: reason =>
      `Deine Karten konnten nicht geladen werden. ${reason}`,
    missing: names => `Diese App kann dies nicht finden: ${names}.`,
  },
  es: {
    loading: 'Cargando tus tarjetas…',
    due: n => (n === 1 ? '1 tarjeta por repasar' : `${n} tarjetas por repasar`),
    course: 'Asignatura',
    all: 'Todas las asignaturas',
    show: 'Mostrar respuesta',
    noAnswer: 'Esta tarjeta todavía no tiene respuesta.',
    again: 'Otra vez',
    good: 'Bien',
    easy: 'Fácil',
    days: n => (n === 0 ? 'hoy' : n === 1 ? '1 día' : `${n} días`),
    done: 'Listo por hoy',
    next: date => `Próxima tarjeta: ${date}`,
    empty: 'Todavía no hay tarjetas',
    addHint:
      'Añade una fila a la tabla de tarjetas: la pregunta es el nombre y la respuesta va en la columna Respuesta.',
    open: 'Abrir la tabla de tarjetas',
    failed: reason => `Tu respuesta no se guardó. ${reason}`,
    readOnly: 'Solo puedes ver esto, no cambiarlo.',
    loadFailed: reason => `No se pudieron cargar tus tarjetas. ${reason}`,
    missing: names => `Esta app no encuentra: ${names}.`,
  },
  fr: {
    loading: 'Chargement de vos cartes…',
    due: n => (n === 1 ? '1 carte à réviser' : `${n} cartes à réviser`),
    course: 'Matière',
    all: 'Toutes les matières',
    show: 'Afficher la réponse',
    noAnswer: "Cette carte n'a pas encore de réponse.",
    again: 'À revoir',
    good: 'Bien',
    easy: 'Facile',
    days: n => (n === 0 ? "aujourd'hui" : n === 1 ? '1 jour' : `${n} jours`),
    done: "Terminé pour aujourd'hui",
    next: date => `Prochaine carte : ${date}`,
    empty: 'Pas encore de cartes',
    addHint:
      'Ajoutez une ligne au tableau des cartes : la question est le nom, la réponse va dans la colonne Réponse.',
    open: 'Ouvrir le tableau des cartes',
    failed: reason => `Votre réponse n'a pas été enregistrée. ${reason}`,
    readOnly: 'Vous pouvez seulement consulter ceci, pas le modifier.',
    loadFailed: reason => `Vos cartes n'ont pas pu être chargées. ${reason}`,
    missing: names => `Cette app ne trouve pas : ${names}.`,
  },
  id: {
    loading: 'Memuat kartu Anda…',
    due: n => `${n} kartu untuk dipelajari`,
    course: 'Mata kuliah',
    all: 'Semua mata kuliah',
    show: 'Tampilkan jawaban',
    noAnswer: 'Kartu ini belum punya jawaban.',
    again: 'Ulangi',
    good: 'Bagus',
    easy: 'Mudah',
    days: n => (n === 0 ? 'hari ini' : `${n} hari`),
    done: 'Selesai untuk hari ini',
    next: date => `Kartu berikutnya: ${date}`,
    empty: 'Belum ada kartu',
    addHint:
      'Tambahkan baris ke tabel kartu: pertanyaan adalah namanya, jawaban ada di kolom Jawaban.',
    open: 'Buka tabel kartu',
    failed: reason => `Jawaban Anda tidak tersimpan. ${reason}`,
    readOnly: 'Anda hanya dapat melihat ini, tidak mengubahnya.',
    loadFailed: reason => `Kartu Anda tidak dapat dimuat. ${reason}`,
    missing: names => `App ini tidak dapat menemukan: ${names}.`,
  },
};

const CSS = `
.fc{height:100%;display:flex;flex-direction:column;gap:var(--t-size-4);padding:var(--t-size-4);
  max-width:46rem;margin:0 auto;font-family:var(--t-font-family);color:var(--t-color-text)}
.fc button,.fc select{font:inherit;color:inherit;cursor:pointer;border:0;border-radius:var(--t-radius);
  background:var(--t-color-bg-1);min-height:2.75rem;padding:var(--t-size-2) var(--t-size-4)}
.fc button:hover{background:var(--t-color-bg-2)}
.fc :focus-visible{outline:2px solid var(--t-color-main);outline-offset:2px}
.fc-top{display:flex;align-items:center;justify-content:space-between;gap:var(--t-size-3);color:var(--t-color-text-light)}
.fc-top select{min-width:0;max-width:60%;color:var(--t-color-text)}
.fc-card{flex:1;min-height:0;overflow:auto;display:flex;background:var(--t-color-bg);
  border:1px solid var(--t-color-bg-2);border-radius:var(--t-radius);padding:var(--t-size-6);text-align:center}
.fc-card.closed{cursor:pointer}
.fc-mid{margin:auto;display:grid;justify-items:center;gap:var(--t-size-5);max-width:32rem;overflow-wrap:anywhere}
.fc-q{font-size:clamp(1.4rem,5vw,2.1rem);line-height:1.3;font-weight:600;text-wrap:balance}
.fc-q.asked{font-size:1.05rem;font-weight:400;color:var(--t-color-text-light)}
.fc-a{font-size:clamp(1.05rem,3.5vw,1.35rem);line-height:1.5;white-space:pre-wrap;text-wrap:pretty}
.fc-hint{color:var(--t-color-text-light)}
.fc-error{color:var(--t-color-alert)}
.fc-error:empty{display:none}
.fc-acts{display:flex;gap:var(--t-size-3)}
.fc-acts button{flex:1 1 0;min-width:0;min-height:4rem;line-height:1.35;padding:var(--t-size-2)}
.fc-acts small{display:block;color:var(--t-color-text-light)}
.fc-acts .main{background:var(--t-color-main);color:var(--t-color-bg)}
.fc-acts .main small{color:inherit}
.fc-acts .main:hover{background:var(--t-color-main-light)}`;

const el = (tag, className, ...children) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children.filter(Boolean));

  return node;
};

/** The local day `days` from today, as a date column stores it. */
function day(days = 0) {
  const d = new Date();
  d.setDate(d.getDate() + days);

  return [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0'),
  ].join('-');
}

/** Why a change was refused, in words for the person who made it. */
const reasonOf = (error, t) =>
  /unauthorized/i.test(error.message) ? t.readOnly : error.message;

export async function view({ root, store }) {
  const { locale = 'en' } = await store.ui.environment().catch(() => ({}));
  const lang = TEXT[locale.slice(0, 2)] ? locale : 'en';
  const t = TEXT[lang.slice(0, 2)];

  const top = el('div', 'fc-top');
  const face = el('div', 'fc-card', el('div', 'fc-mid fc-hint', t.loading));
  const error = el('div', 'fc-error');
  const acts = el('div', 'fc-acts');
  face.setAttribute('aria-live', 'polite');
  error.setAttribute('role', 'alert');
  root.replaceChildren(
    el('style', '', CSS),
    el('div', 'fc', top, face, error, acts),
  );

  let source;
  let col;
  const courses = {};
  let cards = [];
  let queue = [];
  let course = '';
  let open = false;
  /** Answers being saved. Until they are, what is stored is out of date. */
  let pending = 0;
  let failure;
  let stale = false;
  let saving = Promise.resolve();

  const isDue = card => (card.get(col['next-review']) ?? '') <= day();

  const inCourse = card =>
    !course || (card.get(col.course) ?? []).includes(course);
  const current = () => cards.find(card => card.subject === queue[0]);

  async function load() {
    const rows = (await store.getRows(source)).filter(row => row.get(NAME));
    const unknown = new Set(
      rows.flatMap(row => row.get(col.course) ?? []).filter(c => !courses[c]),
    );

    for (const tag of await store.getMany([...unknown].slice(0, PAGE))) {
      if (!tag.error) courses[tag.subject] = tag.get(NAME) ?? tag.title;
    }

    // Answered in the meantime: these rows are from before that.
    if (pending) {
      stale = true;

      return;
    }

    cards = rows;
    stale = false;
    enqueue();
  }

  /** Keeps the order being practised; cards that became due join at the end. */
  function enqueue() {
    const due = cards
      .filter(card => isDue(card) && inCourse(card))
      .map(card => card.subject);
    queue = [
      ...queue.filter(subject => due.includes(subject)),
      ...due.filter(subject => !queue.includes(subject)),
    ];
  }

  /** Days until a card comes back. */
  function interval(card, grade) {
    const now = card.get(col.interval) ?? 0;
    if (grade === 'again') return 0;
    const [first, factor] = grade === 'good' ? [1, 2] : [4, 3.5];

    return now < 1 ? first : Math.min(Math.ceil(now * factor), MAX_INTERVAL);
  }

  function answer(card, grade) {
    const days = interval(card, grade);
    card.set(col.interval, days).set(col['next-review'], day(days));
    queue = queue.filter(subject => subject !== card.subject);
    if (days === 0) queue.push(card.subject);
    open = false;
    error.textContent = '';
    pending++;
    // One at a time, so a card answered twice ends with the second answer.
    saving = saving
      .then(() => card.save())
      .catch(e => {
        failure = e;
      })
      .then(async () => {
        pending--;
        if (pending) return;

        if (failure) {
          // Show what is stored, so a lost answer does not look like a saved one.
          error.textContent = t.failed(reasonOf(failure, t));
          failure = undefined;
          await refresh(true);
        } else if (stale) await refresh();
      });
    draw(true);
  }

  async function refresh(force = false) {
    // Not halfway through a card.
    if ((open || pending) && !force) {
      stale = true;

      return;
    }

    try {
      await load();
    } catch (e) {
      error.textContent = t.loadFailed(e.message);
    }

    draw();
  }

  function show() {
    if (open || !current()) return;
    open = true;
    draw(true);
  }

  function button(label, className, onclick) {
    const node = el('button', className, ...[label].flat());
    node.type = 'button';
    node.onclick = onclick;

    return node;
  }

  function coursePicker() {
    const used = [
      ...new Set(cards.flatMap(card => card.get(col.course) ?? [])),
    ].filter(subject => courses[subject]);
    if (used.length < 2) return undefined;
    const select = el(
      'select',
      '',
      new Option(t.all, ''),
      ...used.map(subject => new Option(courses[subject], subject)),
    );
    select.setAttribute('aria-label', t.course);
    select.value = course;

    select.onchange = () => {
      course = select.value;
      open = false;
      queue = [];
      enqueue();
      draw();
      top.querySelector('select')?.focus();
    };

    return select;
  }

  function drawNothingDue() {
    const dates = cards
      .filter(inCourse)
      .map(card => card.get(col['next-review']))
      .filter(Boolean)
      .sort();
    const next =
      dates[0] &&
      new Date(`${dates[0]}T12:00`).toLocaleDateString(lang, {
        weekday: 'long',
        day: 'numeric',
        month: 'long',
      });
    const hint = cards.length ? next && t.next(next) : t.addHint;
    top.replaceChildren(...[coursePicker()].filter(Boolean));
    face.replaceChildren(
      el(
        'div',
        'fc-mid',
        el('div', 'fc-q', cards.length ? t.done : t.empty),
        hint && el('div', 'fc-hint', hint),
      ),
    );
    acts.replaceChildren(
      button(t.open, '', () => store.ui.openResource(source.table)),
    );
  }

  function drawCard(card) {
    top.replaceChildren(
      ...[
        coursePicker() ??
          el(
            'span',
            '',
            (card.get(col.course) ?? []).map(c => courses[c]).join(', '),
          ),
        el('span', '', t.due(queue.length)),
      ].filter(Boolean),
    );
    face.dataset.atomicSubject = card.subject;
    face.replaceChildren(
      el(
        'div',
        'fc-mid',
        el('div', open ? 'fc-q asked' : 'fc-q', card.get(NAME)),
        open &&
          (card.get(col.answer)
            ? el('div', 'fc-a', card.get(col.answer))
            : el('div', 'fc-hint', t.noAnswer)),
      ),
    );
    acts.replaceChildren(
      ...(open
        ? GRADES.map(grade =>
            button(
              [t[grade], el('small', '', t.days(interval(card, grade)))],
              grade === 'good' ? 'main' : '',
              () => answer(card, grade),
            ),
          )
        : [button(t.show, 'main', show)]),
    );
  }

  /** `focus`: the person did this, so the next button gets the keyboard. */
  function draw(focus = false) {
    const card = current();
    const keep = focus || acts.contains(document.activeElement);
    face.classList.toggle('closed', !!card && !open);
    delete face.dataset.atomicSubject;
    if (card) drawCard(card);
    else drawNothingDue();
    if (keep) (acts.querySelector('.main') ?? acts.firstChild)?.focus();
  }

  try {
    source = (await store.getData())?.tables?.cards;
    if (!source) throw new Error(t.missing('cards'));
    col = await store.getColumns(source.rowClass);
    const missing = COLUMNS.filter(key => !col[key]);
    if (missing.length) throw new Error(t.missing(missing.join(', ')));
    await load();
  } catch (e) {
    face.replaceChildren();
    error.textContent = t.loadFailed(e.message);

    return;
  }

  draw();
  face.onclick = show;

  addEventListener('keydown', event => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.repeat) return;
    // Space on a button presses it, and a list has keys of its own.
    if (event.target.closest?.('select')) return;
    const card = current();
    if (!card) return;

    if (event.key === ' ' && !open && !event.target.closest?.('button')) show();
    else if (open && ['1', '2', '3'].includes(event.key))
      answer(card, GRADES[event.key - 1]);
    else return;
    event.preventDefault();
  });

  let timer;
  store.subscribe(source.table, () => {
    clearTimeout(timer);
    timer = setTimeout(refresh, 400);
  });
  // Cards edited elsewhere, or a new day since this was opened.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void refresh();
  });
}
