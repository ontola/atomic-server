// @vitest-environment jsdom
import { core } from '@tomic/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildStarter, type BuiltStarter } from '../buildStarter.testing';
import type { StarterRow, TemplateDefinition } from '../../model';
import { householdStarter } from '../household';
import {
  openStarterApp,
  refusing,
  rowsIn,
  valuesOf,
} from './openStarterApp.testing';
// @ts-expect-error A starter's app is plain JS.
import { view } from './weekmenu.js';

vi.mock('loro-crdt/web', () => import('loro-crdt/nodejs'));

// A Wednesday: the week is Monday 8 to Sunday 14 March.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2027, 2, 10, 12) });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Rows = Partial<Record<'meals' | 'recipes' | 'groceries', StarterRow[]>>;

/** Only the app and its tables, with other rows when given. */
function menuStarter(rows: Rows): TemplateDefinition {
  const starter = householdStarter();

  return {
    ...starter,
    parts: starter.parts.flatMap(part => {
      if (part.key === 'week-menu') return [part];
      if (
        part.kind !== 'table' ||
        !['meals', 'recipes', 'groceries'].includes(part.key)
      )
        return [];

      return [{ ...part, rows: rows[part.key as keyof Rows] ?? part.rows }];
    }),
  };
}

async function open(
  rows: Rows = {},
  opts?: Parameters<typeof openStarterApp>[3],
) {
  const built = await buildStarter(menuStarter(rows));
  const app = await openStarterApp(built, 'week-menu', view, opts);
  await app.ready;

  return {
    built,
    ...app,
    alert: () => app.root.querySelector('[role=alert]')!.textContent,
    status: () => app.root.querySelector('[role=status]')!.textContent,
    select: (date: string) =>
      app.root.querySelector<HTMLSelectElement>(`[data-date="${date}"]`)!,
    choose: (date: string, name: string) => {
      const select = app.root.querySelector<HTMLSelectElement>(
        `[data-date="${date}"]`,
      )!;
      select.value = [...select.options].find(o => o.text === name)!.value;
      select.dispatchEvent(new Event('change'));
    },
  };
}

const values = (built: BuiltStarter, key: string) =>
  rowsIn(built, key).map(row => valuesOf(built, key, row));

/** The list as "name: amount unit", without what is bought. */
const toBuy = (built: BuiltStarter) =>
  values(built, 'groceries')
    .filter(item => !item.bought)
    .map(i => [i.name, i.quantity, i.unit].filter(Boolean).join(' '))
    .sort();

const recipe = (name: string, ingredients: string): StarterRow => ({
  _id: name,
  name,
  ingredients,
});

const meal = (date: string, name: string): StarterRow => ({
  name,
  date,
  recipe: name,
});

describe('the Week menu app', () => {
  it.each([
    [
      'en',
      ['March 8 – 14', 'Monday 8', 'Serves 4', 'Choose a recipe'],
      'Add ingredients to groceries',
    ],
    [
      'nl',
      ['8 t/m 14 maart', 'maandag 8', 'Voor 4 personen', 'Kies een recept'],
      'Zet ingrediënten bij de boodschappen',
    ],
    [
      'sv',
      ['March 8 – 14', 'Monday 8', 'Serves 4', 'Choose a recipe'],
      'Add ingredients to groceries',
    ],
  ])('shows the week in %s', async (locale, texts, button) => {
    const app = await open({}, { locale });
    // Intl puts thin spaces around the dash of a range.
    const text = app.text()!.replace(/\s/g, ' ');
    for (const expected of texts) expect(text).toContain(expected);
    expect(text).toContain('Pasta with tomato sauce');
    expect(text).toContain('400 g Spaghetti');
    expect(app.button(button).disabled).toBe(false);
    expect(
      app.root.querySelector('[aria-current=date]')!.textContent,
    ).toContain('10');
  });

  it('says that it is loading until the menu is there', async () => {
    const built = await buildStarter(menuStarter({}));
    let show = () => {};
    const loaded = new Promise<void>(resolve => {
      show = resolve;
    });
    const app = await openStarterApp(built, 'week-menu', view, {
      before: op => op === 'query' && loaded,
    });
    await vi.waitFor(() => expect(app.text()).toContain('Loading your menu…'));
    show();
    await app.ready;
    expect(app.text()).not.toContain('Loading');
  });

  it('plans, changes and clears a day', async () => {
    const app = await open({ meals: [] });
    const { rowSubjects } = app.built.tables.recipes;
    app.choose('2027-03-12', 'Pancakes');
    await vi.waitFor(() =>
      expect(values(app.built, 'meals')).toEqual([
        { name: 'Pancakes', date: '2027-03-12', recipe: rowSubjects[4] },
      ]),
    );
    await vi.waitFor(() =>
      expect(app.root.querySelector('[aria-busy]')).toBeNull(),
    );

    app.choose('2027-03-12', 'Lentil soup');
    await vi.waitFor(() =>
      expect(values(app.built, 'meals')).toEqual([
        { name: 'Lentil soup', date: '2027-03-12', recipe: rowSubjects[3] },
      ]),
    );
    await vi.waitFor(() =>
      expect(app.root.querySelector('[aria-busy]')).toBeNull(),
    );

    app.choose('2027-03-12', 'No recipe');
    await vi.waitFor(() => expect(values(app.built, 'meals')).toEqual([]));
    await vi.waitFor(() => expect(app.select('2027-03-12').value).toBe(''));
  });

  it('saves only where the arrow keys end, and keeps the focus', async () => {
    const app = await open({ meals: [] });
    app.select('2027-03-11').focus();
    app.choose('2027-03-11', 'Lentil soup');
    app.choose('2027-03-11', 'Mushroom omelette');
    app.choose('2027-03-11', 'Pancakes');
    expect(document.activeElement).toBe(app.select('2027-03-11'));
    await vi.waitFor(() =>
      expect(values(app.built, 'meals').map(m => m.name)).toEqual(['Pancakes']),
    );
    expect(app.requests.filter(op => op === 'create')).toHaveLength(1);
    await vi.waitFor(() =>
      expect(app.root.querySelector('[aria-busy]')).toBeNull(),
    );
    expect(document.activeElement).toBe(app.select('2027-03-11'));
  });

  it('goes to another week and back', async () => {
    const app = await open();
    app.root.querySelector<HTMLElement>('[aria-label="Next week"]')!.click();
    expect(app.root.querySelector('b')!.textContent).toMatch(/15.*21/);
    expect(app.button('Add ingredients to groceries').disabled).toBe(true);
    app.button('This week').click();
    expect(app.root.querySelector('b')!.textContent).toMatch(/8.*14/);
  });

  it('adds up the ingredients from today on', async () => {
    const app = await open({
      groceries: [],
      recipes: [
        recipe('Gone', '- 1 Cake'),
        recipe('A', '- 400 g Rice\n- 2 Onions\n- Salt'),
        recipe('B', '1,6 kg rice\n\n* 1/2 onions\n- [ ] 250ml Milk\n2 dl milk'),
      ],
      meals: [
        meal('2027-03-09', 'Gone'),
        meal('2027-03-10', 'A'),
        meal('2027-03-14', 'B'),
        // Next week.
        meal('2027-03-15', 'Gone'),
      ],
    });
    app.button('Add ingredients to groceries').click();
    await vi.waitFor(() => expect(app.status()).toBe('Groceries: 4 added.'));
    expect(toBuy(app.built)).toEqual([
      'Milk 450 ml',
      'Onions 3',
      'Rice 2 kg',
      'Salt',
    ]);
    // Written as unbought, so the list's own filter and tick work.
    expect(values(app.built, 'groceries').map(i => i.bought)).toEqual(
      Array(4).fill(false),
    );
  });

  it('counts what the days before need too, a week further on', async () => {
    const app = await open({
      groceries: [],
      recipes: [recipe('A', '- 2 Onions')],
      meals: [meal('2027-03-10', 'A'), meal('2027-03-16', 'A')],
    });

    const add = async (message: string) => {
      app.button('Add ingredients to groceries').click();
      await vi.waitFor(() => expect(app.status()).toBe(message));
    };

    await add('Groceries: 1 added.');
    expect(toBuy(app.built)).toEqual(['Onions 2']);
    app.root.querySelector<HTMLElement>('[aria-label="Next week"]')!.click();
    await add('Groceries: 1 topped up.');
    expect(toBuy(app.built)).toEqual(['Onions 4']);
    app.button('This week').click();
    await add('Groceries: 1 already on the list.');
    expect(toBuy(app.built)).toEqual(['Onions 4']);
  });

  it.each<[string, StarterRow[], string, string[]]>([
    [
      'is all bought: only the week shown',
      [{ name: 'Onions', quantity: 2, bought: true }],
      '- 2 Onions',
      ['Onions 3'],
    ],
    [
      'is still to be bought: both',
      [{ name: 'Onions', quantity: 2, bought: false }],
      '- 2 Onions',
      ['Onions 5'],
    ],
    [
      'is partly bought, in another size of the unit: the rest too',
      [
        { name: 'rice', quantity: 1, unit: 'kg', bought: true },
        { name: 'Rice', quantity: 700, unit: 'g', bought: true },
      ],
      '- 2 kg Rice',
      ['Onions 3', 'Rice 300 g'],
    ],
    [
      'was bought more than once over: the week shown in full',
      [{ name: 'Onions', quantity: 50, bought: true }],
      '- 2 Onions',
      ['Onions 3'],
    ],
    [
      'has no amounts to compare: bought is enough',
      [
        { name: 'Salt', bought: true },
        { name: 'Rice', bought: true },
        { name: 'Beans', quantity: 1, unit: 'can', bought: true },
      ],
      '- Salt\n- 400 g Rice\n- 200 g Beans\n- Pepper',
      ['Onions 3', 'Pepper'],
    ],
  ])(
    'adds a next week when this week %s',
    async (_, groceries, ingredients, expected) => {
      const app = await open({
        groceries,
        recipes: [recipe('A', ingredients), recipe('B', '- 3 Onions')],
        meals: [meal('2027-03-10', 'A'), meal('2027-03-16', 'B')],
      });
      app.root.querySelector<HTMLElement>('[aria-label="Next week"]')!.click();

      const add = async () => {
        app.button('Add ingredients to groceries').click();
        await vi.waitFor(() => expect(app.status()).not.toBe(''));
        expect(toBuy(app.built)).toEqual(expected);
      };

      await add();
      const count = rowsIn(app.built, 'groceries').length;
      await add();
      expect(app.status()).toBe(
        `Groceries: ${expected.length} already on the list.`,
      );
      expect(rowsIn(app.built, 'groceries')).toHaveLength(count);
    },
  );

  it('says so when only the days before have ingredients, all bought', async () => {
    const app = await open({
      groceries: [{ name: 'Onions', quantity: 2, bought: true }],
      recipes: [recipe('A', '- 2 Onions'), recipe('B', '')],
      meals: [meal('2027-03-10', 'A'), meal('2027-03-16', 'B')],
    });
    app.root.querySelector<HTMLElement>('[aria-label="Next week"]')!.click();
    app.button('Add ingredients to groceries').click();
    await vi.waitFor(() =>
      expect(app.status()).toBe('These recipes have no ingredients yet.'),
    );
    expect(toBuy(app.built)).toEqual([]);
  });

  it.each([
    ['en', 'Add ingredients to groceries', 'Groceries: 2 already on the list.'],
    [
      'nl',
      'Zet ingrediënten bij de boodschappen',
      'Boodschappen: 2 al op de lijst.',
    ],
  ])('does not add the same twice in %s', async (locale, add, message) => {
    const app = await open(
      {
        groceries: [],
        recipes: [recipe('A', '- 400 g Rice\n- 2 Onions')],
        meals: [meal('2027-03-10', 'A')],
      },
      { locale },
    );
    app.button(add).click();
    await vi.waitFor(() => expect(app.status()).toContain('2'));
    const before = toBuy(app.built);
    app.button(add).click();
    await vi.waitFor(() => expect(app.status()).toBe(message));
    expect(toBuy(app.built)).toEqual(before);
    expect(rowsIn(app.built, 'groceries')).toHaveLength(2);
  });

  it('tops up what is on the list and leaves what was bought', async () => {
    const app = await open({
      groceries: [
        { name: 'onions', quantity: 1, bought: false },
        { name: 'Rice', bought: false },
        { name: 'Milk', quantity: 2, unit: 'l', bought: false },
        { name: 'Eggs', quantity: 6, bought: true },
      ],
      recipes: [
        recipe('A', '- 3 Onions\n- 400 g Rice\n- 500 ml Milk\n- 2 Eggs'),
      ],
      meals: [meal('2027-03-10', 'A')],
    });
    app.button('Add ingredients to groceries').click();
    await vi.waitFor(() =>
      expect(app.status()).toBe(
        'Groceries: 1 added, 2 topped up, 1 already on the list.',
      ),
    );
    expect(toBuy(app.built)).toEqual([
      'Eggs 2',
      'Milk 2 l',
      'Rice 400 g',
      'onions 3',
    ]);
    expect(rowsIn(app.built, 'groceries')).toHaveLength(5);
  });

  it('says so when the recipes have no ingredients', async () => {
    const app = await open({
      recipes: [recipe('A', '')],
      meals: [meal('2027-03-10', 'A')],
    });
    app.button('Add ingredients to groceries').click();
    await vi.waitFor(() =>
      expect(app.status()).toBe('These recipes have no ingredients yet.'),
    );
  });

  it.each([
    ['en', 'Add your recipes first', 'Open recipes'],
    ['nl', 'Voeg eerst je recepten toe', 'Open recepten'],
  ])('explains an empty recipe table in %s', async (locale, text, button) => {
    const app = await open({ recipes: [], meals: [] }, { locale });
    expect(app.text()).toContain(text);
    app.button(button).click();
    await vi.waitFor(() =>
      expect(app.opened).toEqual([app.built.tables.recipes.tableSubject]),
    );
  });

  it('shows a meal without a recipe under its own name', async () => {
    const app = await open({
      meals: [{ name: 'Eating out', date: '2027-03-11' }],
    });
    const select = app.select('2027-03-11');
    expect(select.selectedOptions[0].text).toBe('Eating out');
    expect(select.parentElement!.textContent).toContain('Eating out');
    expect(app.button('Add ingredients to groceries').disabled).toBe(true);
  });

  it.each([
    ['en', 'This was not saved. ', 'Add ingredients to groceries'],
    ['nl', 'Dit is niet opgeslagen. ', 'Zet ingrediënten bij de boodschappen'],
  ])('shows refused writes in %s', async (locale, text, add) => {
    const app = await open(
      { meals: [meal('2027-03-10', 'A')], recipes: [recipe('A', '- 1 Egg')] },
      {
        locale,
        before: refusing(
          'No write rights',
          'create',
          'save',
          'destroy',
          'apply',
        ),
      },
    );
    app.choose('2027-03-12', 'A');
    await vi.waitFor(() => expect(app.alert()).toBe(`${text}No write rights`));
    // Back to what is stored.
    await vi.waitFor(() => expect(app.select('2027-03-12').value).toBe(''));
    await vi.waitFor(() =>
      expect(app.root.querySelector('[aria-busy]')).toBeNull(),
    );

    app.button(add).click();
    expect(app.alert()).toBe('');
    await vi.waitFor(() => expect(app.alert()).toBe(`${text}No write rights`));
    expect(app.status()).toBe('');
  });

  it('may not write outside the app', async () => {
    const app = await open();
    // The host's own check, as a sanity check on the pretend frame.
    await expect(
      app.store.newResource({ parent: app.built.drive, isA: [] }),
    ).rejects.toThrow('may only write its own data');
  });

  it('shows why the menu could not be loaded', async () => {
    const app = await open({}, { before: refusing('No connection', 'query') });
    expect(app.alert()).toBe('Your menu could not be loaded. No connection');
  });

  it('picks up a recipe that was added elsewhere', async () => {
    const app = await open();
    const { store, tables } = app.built;
    const row = await store.newResource({
      parent: tables.recipes.tableSubject,
      isA: tables.recipes.classSubject,
      propVals: { [core.properties.name]: 'Risotto' },
    });
    await row.save();
    app.changed(tables.recipes.tableSubject);
    await vi.waitFor(() =>
      expect([...app.select('2027-03-10').options].map(o => o.text)).toContain(
        'Risotto',
      ),
    );
  });
});
