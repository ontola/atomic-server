// @wc-ignore-file
// Week menu: a recipe per day, and their ingredients onto the groceries table.
const P = 'https://atomicdata.dev/properties/';
const NAME = `${P}name`;
const COLUMNS = {
  meals: ['date', 'recipe'],
  recipes: ['servings', 'ingredients'],
  groceries: ['quantity', 'unit', 'bought'],
};
/** The value of a day with a meal that is not one of the recipes. */
const OTHER = 'other';

const TEXT = {
  en: {
    loading: 'Loading your menu…',
    pick: 'Choose a recipe',
    none: 'No recipe',
    range: (a, b, format) => format.formatRange(a, b),
    now: 'This week',
    prev: 'Previous week',
    next: 'Next week',
    serves: n => `Serves ${n}`,
    add: 'Add ingredients to groceries',
    hint: 'From today to the end of the week shown. What is already on the list is not added again.',
    added: (added, raised, kept) =>
      `Groceries: ${[
        added && `${added} added`,
        raised && `${raised} topped up`,
        kept && `${kept} already on the list`,
      ]
        .filter(Boolean)
        .join(', ')}.`,
    noIngredients: 'These recipes have no ingredients yet.',
    noRecipes: 'Add your recipes first, then plan them here.',
    openRecipes: 'Open recipes',
    openGroceries: 'Open groceries',
    failed: reason => `This was not saved. ${reason}`,
    // The server names the missing right in words nobody has to know.
    readOnly: 'You can only view this, not change it.',
    loadFailed: reason => `Your menu could not be loaded. ${reason}`,
    missing: names => `This app cannot find: ${names}.`,
  },
  nl: {
    loading: 'Je menu wordt geladen…',
    pick: 'Kies een recept',
    none: 'Geen recept',
    range: (a, b, format) =>
      `${a.getMonth() === b.getMonth() ? a.getDate() : format.format(a)} t/m ${format.format(b)}`,
    now: 'Deze week',
    prev: 'Vorige week',
    next: 'Volgende week',
    serves: n => (n === 1 ? 'Voor 1 persoon' : `Voor ${n} personen`),
    add: 'Zet ingrediënten bij de boodschappen',
    hint: 'Van vandaag tot het einde van de week die je ziet. Wat al op de lijst staat, komt er niet nog eens bij.',
    added: (added, raised, kept) =>
      `Boodschappen: ${[
        added && `${added} toegevoegd`,
        raised && `${raised} opgehoogd`,
        kept && `${kept} al op de lijst`,
      ]
        .filter(Boolean)
        .join(', ')}.`,
    noIngredients: 'Deze recepten hebben nog geen ingrediënten.',
    noRecipes: 'Voeg eerst je recepten toe, dan plan je ze hier in.',
    openRecipes: 'Open recepten',
    openGroceries: 'Open boodschappen',
    failed: reason => `Dit is niet opgeslagen. ${reason}`,
    readOnly: 'Je kunt dit alleen bekijken, niet wijzigen.',
    loadFailed: reason => `Je menu kon niet worden geladen. ${reason}`,
    missing: names => `Deze app kan dit niet vinden: ${names}.`,
  },
  de: {
    loading: 'Dein Menü wird geladen…',
    pick: 'Rezept wählen',
    none: 'Kein Rezept',
    range: (a, b, format) => format.formatRange(a, b),
    now: 'Diese Woche',
    prev: 'Vorherige Woche',
    next: 'Nächste Woche',
    serves: n => (n === 1 ? 'Für 1 Person' : `Für ${n} Personen`),
    add: 'Zutaten zu den Einkäufen hinzufügen',
    hint: 'Von heute bis zum Ende der angezeigten Woche. Was schon auf der Liste steht, kommt nicht noch einmal dazu.',
    added: (added, raised, kept) =>
      `Einkäufe: ${[
        added && `${added} hinzugefügt`,
        raised && `${raised} erhöht`,
        kept && `${kept} schon auf der Liste`,
      ]
        .filter(Boolean)
        .join(', ')}.`,
    noIngredients: 'Diese Rezepte haben noch keine Zutaten.',
    noRecipes: 'Füge zuerst deine Rezepte hinzu, dann planst du sie hier ein.',
    openRecipes: 'Rezepte öffnen',
    openGroceries: 'Einkäufe öffnen',
    failed: reason => `Dies wurde nicht gespeichert. ${reason}`,
    readOnly: 'Du kannst dies nur ansehen, nicht ändern.',
    loadFailed: reason => `Dein Menü konnte nicht geladen werden. ${reason}`,
    missing: names => `Diese App kann dies nicht finden: ${names}.`,
  },
  es: {
    loading: 'Cargando tu menú…',
    pick: 'Elige una receta',
    none: 'Sin receta',
    range: (a, b, format) => format.formatRange(a, b),
    now: 'Esta semana',
    prev: 'Semana anterior',
    next: 'Semana siguiente',
    serves: n => (n === 1 ? 'Para 1 persona' : `Para ${n} personas`),
    add: 'Añadir los ingredientes a la compra',
    hint: 'Desde hoy hasta el final de la semana que ves. Lo que ya está en la lista no se vuelve a añadir.',
    added: (added, raised, kept) =>
      `Lista de la compra: ${[
        added && `${added} añadidos`,
        raised && `${raised} aumentados`,
        kept && `${kept} ya en la lista`,
      ]
        .filter(Boolean)
        .join(', ')}.`,
    noIngredients: 'Estas recetas todavía no tienen ingredientes.',
    noRecipes: 'Añade primero tus recetas y después planifícalas aquí.',
    openRecipes: 'Abrir recetas',
    openGroceries: 'Abrir la lista de la compra',
    failed: reason => `Esto no se guardó. ${reason}`,
    readOnly: 'Solo puedes ver esto, no cambiarlo.',
    loadFailed: reason => `No se pudo cargar tu menú. ${reason}`,
    missing: names => `Esta app no encuentra: ${names}.`,
  },
  fr: {
    loading: 'Chargement de votre menu…',
    pick: 'Choisir une recette',
    none: 'Aucune recette',
    range: (a, b, format) => format.formatRange(a, b),
    now: 'Cette semaine',
    prev: 'Semaine précédente',
    next: 'Semaine suivante',
    serves: n => (n === 1 ? 'Pour 1 personne' : `Pour ${n} personnes`),
    add: 'Ajouter les ingrédients aux courses',
    hint: "D'aujourd'hui à la fin de la semaine affichée. Ce qui est déjà sur la liste n'est pas ajouté une deuxième fois.",
    added: (added, raised, kept) =>
      `Courses : ${[
        added && `${added} ajouté(s)`,
        raised && `${raised} augmenté(s)`,
        kept && `${kept} déjà sur la liste`,
      ]
        .filter(Boolean)
        .join(', ')}.`,
    noIngredients: "Ces recettes n'ont pas encore d'ingrédients.",
    noRecipes: "Ajoutez d'abord vos recettes, puis planifiez-les ici.",
    openRecipes: 'Ouvrir les recettes',
    openGroceries: 'Ouvrir les courses',
    failed: reason => `Ceci n'a pas été enregistré. ${reason}`,
    readOnly: 'Vous pouvez seulement consulter ceci, pas le modifier.',
    loadFailed: reason => `Votre menu n'a pas pu être chargé. ${reason}`,
    missing: names => `Cette app ne trouve pas : ${names}.`,
  },
  id: {
    loading: 'Memuat menu Anda…',
    pick: 'Pilih resep',
    none: 'Tanpa resep',
    range: (a, b, format) => format.formatRange(a, b),
    now: 'Minggu ini',
    prev: 'Minggu sebelumnya',
    next: 'Minggu berikutnya',
    serves: n => `Untuk ${n} orang`,
    add: 'Tambahkan bahan ke belanjaan',
    hint: 'Dari hari ini sampai akhir minggu yang ditampilkan. Yang sudah ada di daftar tidak ditambahkan lagi.',
    added: (added, raised, kept) =>
      `Belanjaan: ${[
        added && `${added} ditambahkan`,
        raised && `${raised} dinaikkan`,
        kept && `${kept} sudah ada di daftar`,
      ]
        .filter(Boolean)
        .join(', ')}.`,
    noIngredients: 'Resep ini belum punya bahan.',
    noRecipes: 'Tambahkan resep Anda dulu, lalu rencanakan di sini.',
    openRecipes: 'Buka resep',
    openGroceries: 'Buka belanjaan',
    failed: reason => `Ini tidak tersimpan. ${reason}`,
    readOnly: 'Anda hanya dapat melihat ini, tidak mengubahnya.',
    loadFailed: reason => `Menu Anda tidak dapat dimuat. ${reason}`,
    missing: names => `App ini tidak dapat menemukan: ${names}.`,
  },
};

const CSS = `
.wm{min-height:100%;display:flex;flex-direction:column;gap:var(--t-size-4);padding:var(--t-size-4);
  font-family:var(--t-font-family);color:var(--t-color-text)}
.wm button,.wm select{font:inherit;cursor:pointer}
.wm button:not(.atomic-button){border:0;background:var(--t-color-bg-1);color:inherit;border-radius:var(--t-radius);
  min-width:2.75rem;min-height:2.75rem;padding:0 var(--t-size-3)}
.wm button:not(.atomic-button):hover{background:var(--t-color-bg-2)}
.wm [hidden]{display:none!important}
.wm :focus-visible{outline:2px solid var(--t-color-main);outline-offset:2px}
.wm-top{display:flex;align-items:center;gap:var(--t-size-2)}
.wm-top b{font-size:1.2rem;font-weight:600;flex:1;min-width:0}
.wm-days{flex:1;display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:var(--t-size-3)}
.wm-day{position:relative;display:flex;flex-direction:column;gap:var(--t-size-2);
  padding:var(--t-size-4) var(--t-size-3);background:var(--t-color-bg-1);border-radius:var(--t-radius);min-width:0}
.wm-day:hover{background:var(--t-color-bg-2)}
.wm-day:focus-within{outline:2px solid var(--t-color-main)}
.wm-date{color:var(--t-color-text-light);font-size:.9rem}
.today .wm-date{color:var(--t-color-main);font-weight:600}
.wm-name{font-weight:600;line-height:1.3;hyphens:auto;overflow-wrap:break-word;min-width:0}
.wm-name.none{font-weight:400;color:var(--t-color-text-light)}
.wm-more{color:var(--t-color-text-light);font-size:.85rem;line-height:1.5;white-space:pre-line;overflow-wrap:break-word}
.wm-day select{position:absolute;inset:0;width:100%;height:100%;opacity:0}
.wm-empty{flex:1;display:grid;place-content:center;justify-items:center;gap:var(--t-size-4);text-align:center}
.wm-error{color:var(--t-color-alert)}
.wm-error:empty,.wm-status:empty{display:none}
.wm-foot{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:var(--t-size-3);
  position:sticky;bottom:0;padding:var(--t-size-2) 0;background:var(--t-color-bg-body)}
.wm-foot .wm-more{flex:1 1 14rem}
.wm-foot .atomic-button{min-height:2.75rem}
.wm-foot .atomic-button:disabled{opacity:.5;cursor:default}
@media (max-width:760px){
  .wm-days{flex:none;grid-template-columns:minmax(0,1fr);gap:var(--t-size-2)}
  .wm-day{flex-direction:row;align-items:center;gap:var(--t-size-3);padding:var(--t-size-2) var(--t-size-4);min-height:3.4rem}
  .wm-date{flex:0 0 7rem}
  .wm-day .wm-more{display:none}
  .wm-foot .atomic-button{flex:1 1 100%}
}`;

const el = (tag, className, ...children) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children.filter(Boolean));

  return node;
};

/** A local day, as a date column stores it. */
const dayOf = d =>
  [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0'),
  ].join('-');

/** The seven days of the week `weeks` from now, Monday first. */
function weekFrom(weeks) {
  const now = new Date();
  const monday = now.getDate() - ((now.getDay() + 6) % 7) + weeks * 7;

  return Array.from(
    { length: 7 },
    (_, i) => new Date(now.getFullYear(), now.getMonth(), monday + i, 12),
  );
}

/** Units that can be added up, as [the unit to count in, how many of it]. */
const UNITS = {
  g: ['g', 1],
  gr: ['g', 1],
  gram: ['g', 1],
  grams: ['g', 1],
  kg: ['g', 1000],
  kilo: ['g', 1000],
  ml: ['ml', 1],
  cl: ['ml', 10],
  dl: ['ml', 100],
  l: ['ml', 1000],
  liter: ['ml', 1000],
  liters: ['ml', 1000],
  litre: ['ml', 1000],
  litres: ['ml', 1000],
  tbsp: ['tbsp', 1],
  tsp: ['tsp', 1],
  el: ['el', 1],
  tl: ['tl', 1],
};
const LINE = new RegExp(
  `^(\\d+/\\d+|\\d+(?:[.,]\\d+)?)\\s*(?:(${Object.keys(UNITS).join('|')})\\.?)?\\s+(.+)$`,
  'i',
);

function toNumber(text) {
  const [top, bottom] = text.split('/');
  if (Number(bottom)) return top / bottom;

  // 1.000 and 1,000 are a thousand, 1.5 and 1,5 are one and a half.
  return /^[1-9]\d{0,2}[.,]\d{3}$/.test(text)
    ? Number(text.replace(/[.,]/, ''))
    : Number(text.replace(',', '.'));
}

const counted = (amount, unit = '') => {
  const [base, times] = UNITS[unit.trim().toLowerCase()] ?? [
    unit.trim().toLowerCase(),
    1,
  ];

  return { amount: amount && amount * times, unit: base };
};

/** "- 400 g pasta" is `{ name: 'pasta', amount: 400, unit: 'g' }`. */
function parseIngredient(line) {
  const text = line
    .trim()
    .replace(/^[-*•]\s+(\[[ x]\]\s+)?/i, '')
    .trim();
  if (!text) return undefined;
  const [, amount, unit, name] = text.match(LINE) ?? [];

  return name
    ? { name, ...counted(toNumber(amount), unit) }
    : { name: text, amount: undefined, unit: '' };
}

/** How an amount is written on the list: whole numbers, 2000 g as 2 kg. */
function written({ amount, unit }) {
  if (amount === undefined) return {};
  const whole = Math.ceil(amount);
  const large = { g: 'kg', ml: 'l' }[unit];

  return large && whole % 1000 === 0
    ? { quantity: whole / 1000, unit: large }
    : { quantity: whole, unit };
}

/** Every ingredient once per unit, with its amounts added up. */
function addUp(ingredients) {
  const wanted = new Map();

  for (const item of ingredients) {
    const key = JSON.stringify([item.name.toLowerCase(), item.unit]);
    const { name = item.name, amount } = wanted.get(key) ?? {};
    wanted.set(key, {
      ...item,
      name,
      amount: amount === undefined ? item.amount : amount + (item.amount ?? 0),
    });
  }

  return [...wanted.values()];
}

/**
 * What is left to buy of an ingredient, as a list of one or none. Without
 * amounts to compare, having bought it at all counts as enough.
 */
function leftToBuy(item, bought) {
  const same = bought.filter(i => i.name === item.name.toLowerCase());
  if (!same.length) return [item];
  const inUnit = same.filter(i => i.unit === item.unit);
  if (!inUnit.length || [item, ...same].some(i => i.amount === undefined))
    return [];
  const amount = inUnit.reduce((left, i) => left - i.amount, item.amount);

  return amount > 0 ? [{ ...item, amount }] : [];
}

/**
 * What has to change on the list to have the ingredients on it for the week
 * shown and the days before it. What was bought only counts for the days
 * before: it may be from long ago, and must not leave the week shown short. An
 * item that still has to be bought stays, or gets the larger amount.
 */
function planGroceries({ before, shown }, items) {
  const bought = items.filter(i => i.bought);
  const open = items.filter(i => !i.bought);
  const wanted = addUp([
    ...addUp(before).flatMap(item => leftToBuy(item, bought)),
    ...shown,
  ]);
  const plan = { create: [], raise: [], kept: 0 };

  for (const item of wanted) {
    const same = open.filter(i => i.name === item.name.toLowerCase());
    const found =
      item.amount === undefined
        ? same[0]
        : (same.find(i => i.unit === item.unit && i.amount !== undefined) ??
          same.find(i => i.amount === undefined));

    if (!found) plan.create.push(item);
    else if (item.amount === undefined || found.amount >= item.amount)
      plan.kept++;
    else plan.raise.push({ ...item, subject: found.subject });
  }

  return plan;
}

/** Why a change was refused, in words for the person who made it. */
const reasonOf = (error, t) =>
  /unauthorized/i.test(error.message) ? t.readOnly : error.message;

export async function view({ root, store }) {
  const { locale = 'en' } = await store.ui.environment().catch(() => ({}));
  const lang = TEXT[locale.slice(0, 2)] ? locale : 'en';
  const t = TEXT[lang.slice(0, 2)];
  const longDate = new Intl.DateTimeFormat(lang, {
    day: 'numeric',
    month: 'long',
  });
  document.documentElement.lang = lang; // so long recipe names hyphenate

  let tables;
  const col = {};
  let week = 0;
  let recipes = [];
  let meals = [];
  /** Choices not saved yet: day to recipe. */
  const drafts = new Map();
  const timers = new Map();
  let running = 0;
  let work = Promise.resolve();

  function button(label, onclick, className = '') {
    const node = el('button', className, label);
    node.type = 'button';
    node.onclick = onclick;

    return node;
  }

  const goTo = to => () => {
    week = to();
    status.textContent = '';
    draw();
  };

  const labelled = (node, label) => {
    node.setAttribute('aria-label', label);
    node.title = label;

    return node;
  };

  const range = el('b');
  const thisWeek = button(
    t.now,
    goTo(() => 0),
  );
  const top = el(
    'div',
    'wm-top',
    range,
    thisWeek,
    labelled(
      button(
        '‹',
        goTo(() => week - 1),
      ),
      t.prev,
    ),
    labelled(
      button(
        '›',
        goTo(() => week + 1),
      ),
      t.next,
    ),
  );
  const main = el('div', 'wm-empty', t.loading);
  const error = el('div', 'wm-error');
  error.setAttribute('role', 'alert');
  const status = el('span', 'wm-status');
  status.setAttribute('role', 'status');
  const hint = el('span', '', t.hint);
  const openGroceries = button(t.openGroceries, () =>
    store.ui.openResource(tables.groceries.table),
  );
  const add = button(t.add, () => addGroceries(), 'atomic-button');
  const foot = el(
    'div',
    'wm-foot',
    el('div', 'wm-more', status, hint),
    openGroceries,
    add,
  );
  top.hidden = foot.hidden = true;
  root.replaceChildren(
    el('style', '', CSS),
    el('div', 'wm', top, main, error, foot),
  );

  const recipeOf = meal =>
    recipes.find(r => r.subject === meal?.get(col.meals.recipe));
  const mealOn = date => meals.find(m => m.get(col.meals.date) === date);
  const linesOf = recipe =>
    (recipe?.get(col.recipes.ingredients) ?? '')
      .split('\n')
      .map(parseIngredient)
      .filter(Boolean);

  const amountOf = item => {
    const { quantity, unit } = written(item);

    return [quantity, unit, item.name].filter(Boolean).join(' ');
  };

  /** What is chosen for a day: a recipe, `OTHER`, or nothing. */
  function chosenOn(date) {
    if (drafts.has(date)) return drafts.get(date);
    const meal = mealOn(date);

    return recipeOf(meal)?.subject ?? (meal?.get(NAME) ? OTHER : '');
  }

  async function load() {
    const [allRecipes, allMeals] = await Promise.all([
      store.getRows(tables.recipes),
      store.getRows(tables.meals),
    ]);
    recipes = allRecipes
      .filter(recipe => recipe.get(NAME))
      .sort((a, b) => a.get(NAME).localeCompare(b.get(NAME), lang));
    meals = allMeals;
  }

  /** Runs one change at a time, then shows what is stored. */
  function run(change) {
    running++;
    main.setAttribute('aria-busy', 'true');
    error.textContent = status.textContent = '';
    work = work
      .then(change)
      .catch(e => {
        error.textContent = t.failed(reasonOf(e, t));
      })
      .then(load)
      .catch(e => {
        error.textContent ||= t.loadFailed(e.message);
      })
      .then(() => {
        running--;
        if (!running) main.removeAttribute('aria-busy');
        draw();
      });

    return work;
  }

  function choose(date, subject) {
    drafts.set(date, subject);
    draw();
    clearTimeout(timers.get(date));
    // The arrow keys pass every recipe on the way to the right one.
    timers.set(
      date,
      setTimeout(() => {
        timers.delete(date);
        run(() =>
          save(date, subject).finally(() => {
            // Chosen again in the meantime: that one is still to be saved.
            if (!timers.has(date)) drafts.delete(date);
          }),
        );
      }, 300),
    );
  }

  async function save(date, subject) {
    const meal = mealOn(date);
    const unchanged = recipeOf(meal)?.subject === subject;
    if (subject === OTHER || (subject && unchanged)) return;

    if (!subject) {
      await meal?.destroy();

      return;
    }

    const values = {
      [NAME]: recipes.find(r => r.subject === subject).get(NAME),
      [col.meals.recipe]: subject,
    };

    if (meal) {
      for (const [property, value] of Object.entries(values))
        meal.set(property, value);
      await meal.save();
    } else {
      await store.newResource({
        parent: tables.meals.table,
        isA: [tables.meals.rowClass],
        propVals: { ...values, [col.meals.date]: date },
      });
    }
  }

  /**
   * The recipes still to be cooked, from today: in the week shown, and on the
   * days before it. The groceries are for both, or an item that is on the list
   * for the days before counts as enough for the week shown.
   */
  function toCook() {
    const recipesBySubject = new Map(recipes.map(r => [r.subject, r]));
    const days = weekFrom(week);
    const first = dayOf(days[0]);
    const last = dayOf(days[6]);
    const found = { before: [], shown: [] };

    for (const d = new Date(); dayOf(d) <= last; d.setDate(d.getDate() + 1)) {
      const recipe = recipesBySubject.get(chosenOn(dayOf(d)));
      if (recipe) found[dayOf(d) < first ? 'before' : 'shown'].push(recipe);
    }

    return found;
  }

  function addGroceries() {
    if (running) return;
    const { before, shown } = toCook();
    const ingredients = {
      before: before.flatMap(linesOf),
      shown: shown.flatMap(linesOf),
    };
    let message = t.noIngredients;
    run(async () => {
      const { quantity, unit, bought } = col.groceries;
      const items = (await store.getRows(tables.groceries))
        .filter(item => item.get(NAME))
        .map(item => ({
          subject: item.subject,
          name: item.get(NAME).trim().toLowerCase(),
          bought: !!item.get(bought),
          ...counted(item.get(quantity), item.get(unit)),
        }));
      const plan = planGroceries(ingredients, items);

      const values = item => {
        const amount = written(item);

        return {
          ...(amount.quantity ? { [quantity]: amount.quantity } : {}),
          ...(amount.unit ? { [unit]: amount.unit } : {}),
        };
      };

      const changes = [
        ...plan.create.map((item, i) => ({
          op: 'create',
          localId: `item-${i}`,
          parent: tables.groceries.table,
          isA: [tables.groceries.rowClass],
          set: { [NAME]: item.name, [bought]: false, ...values(item) },
        })),
        ...plan.raise.map(item => ({
          op: 'set',
          subject: item.subject,
          set: values(item),
        })),
      ];
      if (changes.length) await store.apply(changes);
      if (changes.length || plan.kept)
        message = t.added(plan.create.length, plan.raise.length, plan.kept);
    }).then(() => {
      if (error.textContent) return;
      status.textContent = message;
      hint.hidden = true;
    });
  }

  function drawDay(d) {
    const date = dayOf(d);
    const chosen = chosenOn(date);
    const recipe = recipes.find(r => r.subject === chosen);
    const other = mealOn(date)?.get(NAME);
    const name = recipe?.get(NAME) ?? (chosen === OTHER ? other : undefined);
    const servings = recipe?.get(col.recipes.servings);

    const select = el(
      'select',
      '',
      new Option(name ? t.none : t.pick, ''),
      chosen === OTHER && new Option(other, OTHER),
      ...recipes.map(r => new Option(r.get(NAME), r.subject)),
    );
    select.setAttribute(
      'aria-label',
      d.toLocaleDateString(lang, {
        weekday: 'long',
        day: 'numeric',
        month: 'long',
      }),
    );
    select.dataset.date = date;
    select.value = chosen;
    select.onchange = () => choose(date, select.value);

    const isToday = date === dayOf(new Date());
    const card = el(
      'div',
      isToday ? 'wm-day today' : 'wm-day',
      el(
        'div',
        'wm-date',
        `${d.toLocaleDateString(lang, { weekday: 'long' })} ${d.getDate()}`,
      ),
      el('div', name ? 'wm-name' : 'wm-name none', name ?? t.pick),
      recipe &&
        el(
          'div',
          'wm-more',
          [
            ...(servings ? [t.serves(servings), ''] : []),
            ...linesOf(recipe).map(amountOf),
          ].join('\n'),
        ),
      select,
    );
    if (isToday) card.setAttribute('aria-current', 'date');

    return card;
  }

  function draw() {
    const days = weekFrom(week);
    range.textContent = t.range(days[0], days[6], longDate);
    thisWeek.hidden = week === 0;
    hint.hidden = !!status.textContent;
    add.disabled = toCook().shown.length === 0;
    top.hidden = foot.hidden = recipes.length === 0;

    if (recipes.length === 0) {
      main.className = 'wm-empty';
      main.replaceChildren(
        el('div', '', t.noRecipes),
        button(t.openRecipes, () =>
          store.ui.openResource(tables.recipes.table),
        ),
      );

      return;
    }

    const focused = main.contains(document.activeElement)
      ? document.activeElement.dataset.date
      : undefined;
    main.className = 'wm-days';
    main.replaceChildren(...days.map(drawDay));
    if (focused) main.querySelector(`[data-date="${focused}"]`)?.focus();
  }

  try {
    ({ tables = {} } = (await store.getData()) ?? {});

    for (const [key, wanted] of Object.entries(COLUMNS)) {
      if (!tables[key]) throw new Error(t.missing(key));
      col[key] = await store.getColumns(tables[key].rowClass);
      const missing = wanted.filter(column => !col[key][column]);
      if (missing.length) throw new Error(t.missing(missing.join(', ')));
    }

    await load();
  } catch (e) {
    main.replaceChildren();
    error.textContent = t.loadFailed(e.message);

    return;
  }

  draw();

  async function refresh() {
    // A change being saved shows what is stored when it is done.
    if (running || drafts.size) return;

    try {
      await load();
      draw();
    } catch (e) {
      error.textContent = t.loadFailed(e.message);
    }
  }

  let timer;

  for (const key of ['meals', 'recipes']) {
    store.subscribe(tables[key].table, () => {
      clearTimeout(timer);
      timer = setTimeout(refresh, 400);
    });
  }

  // Recipes edited elsewhere, or a new day since this was opened.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void refresh();
  });
}
