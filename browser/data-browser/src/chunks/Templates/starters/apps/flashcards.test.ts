// @vitest-environment jsdom
import { core } from '@tomic/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildStarter, type BuiltStarter } from '../buildStarter.testing';
import type { StarterRow, TemplateDefinition } from '../../model';
import { studentStarter } from '../student';
// @ts-expect-error A starter's app is plain JS.
import { view } from './flashcards.js';
import {
  openStarterApp,
  refusing,
  rowsIn,
  valuesOf,
} from './openStarterApp.testing';

vi.mock('loro-crdt/web', () => import('loro-crdt/nodejs'));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2027, 2, 10, 12) });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Only the app and its cards, with other cards when given. */
function cardsStarter(rows?: StarterRow[]): TemplateDefinition {
  const starter = studentStarter();

  return {
    ...starter,
    parts: starter.parts.flatMap(part =>
      part.key === 'flashcards'
        ? [part]
        : part.key === 'cards' && part.kind === 'table'
          ? [{ ...part, rows: rows ?? part.rows }]
          : [],
    ),
  };
}

async function open(
  rows?: StarterRow[],
  opts?: Parameters<typeof openStarterApp>[3],
) {
  const built = await buildStarter(cardsStarter(rows));
  const app = await openStarterApp(built, 'flashcards', view, opts);
  await app.ready;

  return { built, ...app };
}

const stored = (built: BuiltStarter, name: string) => {
  const row = rowsIn(built, 'cards').find(r => r.title === name)!;
  const values = valuesOf(built, 'cards', row);

  return [values['next-review'], values.interval];
};

const press = (key: string, target: EventTarget = document.body) =>
  target.dispatchEvent(
    new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
  );

const card = (name: string, more: StarterRow = {}): StarterRow => ({
  name,
  answer: `Answer to ${name}`,
  ...more,
});

describe('the Flashcards app', () => {
  it.each([
    ['en', '4 cards to review', 'Show answer', ['Again', 'Good', 'Easy']],
    [
      'nl-NL',
      '4 kaarten te oefenen',
      'Toon antwoord',
      ['Opnieuw', 'Goed', 'Makkelijk'],
    ],
    // A language the app does not have.
    ['sv', '4 cards to review', 'Show answer', ['Again', 'Good', 'Easy']],
  ])('shows a due card and then its answer in %s', async (...expected) => {
    const [locale, due, show, grades] = expected;
    const app = await open(undefined, { locale });
    expect(app.text()).toContain(due);
    expect(app.text()).toContain('What do mitochondria do?');
    expect(app.text()).not.toContain('sugar and oxygen');

    app.button(show).click();
    expect(app.text()).toContain('sugar and oxygen');
    for (const grade of grades)
      expect(app.button(new RegExp(`^${grade}`))).toBeTruthy();
  });

  it('says that it is loading until the cards are there', async () => {
    const built = await buildStarter(cardsStarter());
    let show = () => {};
    const loaded = new Promise<void>(resolve => {
      show = resolve;
    });
    const app = await openStarterApp(built, 'flashcards', view, {
      before: op => op === 'query' && loaded,
    });
    await vi.waitFor(() => expect(app.text()).toBe('Loading your cards…'));
    show();
    await app.ready;
    expect(app.text()).not.toContain('Loading');
  });

  it.each([
    // A new card, and one that was known for four days.
    ['Again', undefined, '2027-03-10', 0],
    ['Good', undefined, '2027-03-11', 1],
    ['Easy', undefined, '2027-03-14', 4],
    ['Again', 4, '2027-03-10', 0],
    ['Good', 4, '2027-03-18', 8],
    ['Easy', 4, '2027-03-24', 14],
    ['Easy', 300, '2028-03-09', 365],
  ])(
    '%s after an interval of %s: back on %s',
    async (grade, interval, date, days) => {
      const app = await open([
        card('A', interval ? { interval, 'next-review': '2027-03-09' } : {}),
      ]);
      app.button('Show answer').click();
      app.button(new RegExp(`^${grade}`)).click();
      await vi.waitFor(() =>
        expect(stored(app.built, 'A')).toEqual([date, days]),
      );
      expect(app.text()).toContain(days ? 'Done for today' : 'Show answer');
    },
  );

  it('repeats a card you did not know after the others', async () => {
    const app = await open([card('First'), card('Second')]);
    const shown = () =>
      app.root.querySelector('[data-atomic-subject]')?.textContent;
    const first = shown();
    app.button('Show answer').click();
    app.button(/^Again/).click();
    expect(shown()).not.toBe(first);
    app.button('Show answer').click();
    app.button(/^Good/).click();
    expect(shown()).toBe(first);
    app.button('Show answer').click();
    app.button(/^Good/).click();
    expect(app.text()).toContain('Done for today');
    // Answered twice in a row: the last answer is the one that is kept.
    await vi.waitFor(() =>
      expect(stored(app.built, first!)).toEqual(['2027-03-11', 1]),
    );
  });

  it('works with the keyboard alone', async () => {
    const app = await open([card('A'), card('B')]);
    press(' ');
    expect(app.text()).toContain('Answer to');
    // Space or Enter now presses Good.
    expect(document.activeElement).toBe(app.button(/^Good/));
    press('3', document.activeElement!);
    expect(document.activeElement).toBe(app.button('Show answer'));
    // Space on a button is left to the button.
    const space = new KeyboardEvent('keydown', {
      key: ' ',
      bubbles: true,
      cancelable: true,
    });
    document.activeElement!.dispatchEvent(space);
    expect(space.defaultPrevented).toBe(false);
    await vi.waitFor(() =>
      expect(
        rowsIn(app.built, 'cards').filter(
          r => valuesOf(app.built, 'cards', r).interval === 4,
        ),
      ).toHaveLength(1),
    );
  });

  it('practises one course', async () => {
    const app = await open();
    const select = app.root.querySelector('select')!;
    expect([...select.options].map(o => o.text)).toEqual(
      expect.arrayContaining(['All courses', 'Biology', 'History', 'French']),
    );
    select.value = [...select.options].find(o => o.text === 'Biology')!.value;
    select.dispatchEvent(new Event('change'));
    expect(app.text()).toContain('2 cards to review');
  });

  it.each([
    ['en', 'No cards yet', 'Open the cards table'],
    ['nl', 'Nog geen kaarten', 'Open de tabel met kaarten'],
  ])('explains an empty table in %s', async (locale, text, button) => {
    const app = await open([], { locale });
    expect(app.text()).toContain(text);
    app.button(button).click();
    await vi.waitFor(() =>
      expect(app.opened).toEqual([app.built.tables.cards.tableSubject]),
    );
  });

  it.each([
    ['en', 'Done for today', 'Next card: Friday, March 12'],
    ['nl', 'Klaar voor vandaag', 'Volgende kaart: vrijdag 12 maart'],
  ])('says when the next card comes in %s', async (locale, done, next) => {
    const app = await open(
      [
        card('A', { 'next-review': '2027-03-20' }),
        card('B', { 'next-review': '2027-03-12' }),
      ],
      { locale },
    );
    expect(app.text()).toContain(done);
    expect(app.text()).toContain(next);
  });

  it('skips a row without a question and says when an answer is missing', async () => {
    const app = await open([{ name: 'A' }, { answer: 'Lost' }]);
    expect(app.text()).toContain('1 card to review');
    app.button('Show answer').click();
    expect(app.text()).toContain('This card has no answer yet.');
  });

  it.each([
    ['en', 'Your answer was not saved. No write rights'],
    ['nl', 'Je antwoord is niet opgeslagen. No write rights'],
  ])('shows a refused write and the card again in %s', async (locale, text) => {
    const app = await open([card('A')], {
      locale,
      before: refusing('No write rights', 'save'),
    });
    app.root.querySelector<HTMLElement>('.main')!.click();
    app.root.querySelector<HTMLElement>('.main')!.click();
    await vi.waitFor(() =>
      expect(app.root.querySelector('[role=alert]')!.textContent).toBe(text),
    );
    await vi.waitFor(() =>
      expect(app.root.querySelector('[data-atomic-subject]')).toBeTruthy(),
    );
    expect(stored(app.built, 'A')).toEqual([undefined, undefined]);
  });

  it('shows why the cards could not be loaded', async () => {
    const app = await open([card('A')], {
      before: refusing('No connection', 'query'),
    });
    expect(app.root.querySelector('[role=alert]')!.textContent).toBe(
      'Your cards could not be loaded. No connection',
    );
  });

  it('picks up a card that was added elsewhere, but not during a card', async () => {
    const app = await open([card('A')]);
    const { store, tables } = app.built;

    const add = async (name: string) => {
      const row = await store.newResource({
        parent: tables.cards.tableSubject,
        isA: tables.cards.classSubject,
        propVals: { [core.properties.name]: name },
      });
      await row.save();
      app.changed(tables.cards.tableSubject);
    };

    await add('B');
    await vi.waitFor(() => expect(app.text()).toContain('2 cards'));
    app.button('Show answer').click();
    await add('C');
    await new Promise(resolve => setTimeout(resolve, 600));
    expect(app.text()).toContain('Answer to A');
    app.button(/^Good/).click();
    await vi.waitFor(() => expect(app.text()).toContain('2 cards'));
  });

  it('loads more cards than one query answers', async () => {
    const built = await buildStarter(cardsStarter([card('A')]));
    const { store, tables } = built;

    for (let i = 0; i < 520; i++) {
      const row = await store.newResource({
        parent: tables.cards.tableSubject,
        isA: tables.cards.classSubject,
        propVals: { [core.properties.name]: `Card ${i}` },
      });
      await row.save();
    }

    const app = await openStarterApp(built, 'flashcards', view);
    await app.ready;
    expect(app.text()).toContain('521 cards to review');
  }, 60_000);
});
