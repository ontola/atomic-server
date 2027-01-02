// @vitest-environment jsdom
// @wc-ignore-file
import { expect, it, vi } from 'vitest';
import { core, urls } from '@tomic/react';
import { formTexts } from './formTexts';
import type { CheckedApp } from './checkBridge';
import { checkView, tryView, useAppPage, type View } from './openApp.testing';

/**
 * What a small model keeps writing into an app, taken from apps it made. Each
 * of these went wrong without a word: it has to work, or be said.
 */

const { name, shortname, requires, recommends, datatype, classtype } =
  core.properties;
const PLANTS = { table: 'atomic:plants', rowClass: 'atomic:plant' };
const PARENT = 'https://atomicdata.dev/properties/parent';

const column = (label: string, type: string) => ({
  [name]: label,
  [shortname]: label.toLowerCase().replaceAll(' ', '-'),
  [datatype]: type,
});

const known = (): CheckedApp => ({
  app: 'atomic:app',
  data: { ...PLANTS, tables: { plants: PLANTS } },
  resources: {
    'atomic:app': { [name]: 'Planten' },
    [PLANTS.table]: { [name]: 'Planten', [classtype]: PLANTS.rowClass },
    [PLANTS.rowClass]: {
      [name]: 'Plant',
      [requires]: [name],
      [recommends]: ['atomic:every', 'atomic:kind'],
    },
    [name]: { [shortname]: 'name', [datatype]: urls.datatypes.string },
    'atomic:every': column('Water om de zoveel dagen', urls.datatypes.integer),
    'atomic:kind': column('Soort', urls.datatypes.string),
  },
});

/* eslint-disable @typescript-eslint/no-explicit-any */
type Uses = (given: { root: HTMLElement; store: any }) => Promise<void>;
const tryApp = (view: Uses, steps: Parameters<typeof tryView>[2]) =>
  tryView(known(), view as View, steps);

useAppPage();

it('takes a column for the object that a model expects, also when guarded', async () => {
  const report = await tryApp(
    async ({ root, store }) => {
      const cols = await store.getColumns(PLANTS.rowClass);
      const every =
        cols['Water om de zoveel dagen'] &&
        cols['Water om de zoveel dagen'].property;
      const kind = cols.Soort?.property;
      const plant = await store.newResource({
        parent: PLANTS.table,
        isA: [PLANTS.rowClass],
        propVals: { [name]: 'Varen', [every]: 3, [kind]: 'Binnen' },
      });
      const days = (every && plant.get(every)) || 7;
      root.innerHTML = `<p>elke ${days} dagen, ${plant.text(kind)}</p>`;
      root.append(`${'any other text' as any as { property?: string }}`);
      root.append(` ${('Varen' as any).property}`);
    },
    [{ see: 'elke 3 dagen, Binnen' }, { see: 'undefined' }],
  );

  expect(report.tried).toBe('ok');
});

it('keeps the style that an app draws over', async () => {
  const look = () =>
    [...document.querySelectorAll('style')].filter(({ textContent }) =>
      textContent.includes('.pc'),
    );
  const report = await tryApp(
    async ({ root }) => {
      root.innerHTML = '<style>.pc.w{color:#fff}</style>';

      const draw = (turn: number) => {
        root.innerHTML = `<h1>Beurt ${turn}</h1><b class="pc w">K</b>`;
        root.querySelector('b')!.onclick = () => draw(turn + 1);
      };

      draw(1);
    },
    [{ press: 'K' }, { see: 'Beurt 2' }],
  );

  expect(report.tried).toBe('ok');
  expect(look()).toHaveLength(1);
  const [kept] = look();
  expect(kept.parentElement).toBe(document.head);

  // It brings its own now, so that one is all there is.
  const root = document.getElementById('root')!;
  root.innerHTML = '<style>.pc{color:red}</style><b class="pc">K</b>';
  await Promise.resolve();
  expect(look().map(({ parentElement }) => parentElement)).toEqual([root]);

  // Taken away by itself: on purpose.
  root.querySelector('style')!.remove();
  await Promise.resolve();
  expect(look()).toEqual([]);
});

it('gives more rows at once than the host does', async () => {
  const report = await tryApp(
    async ({ root, store }) => {
      const set = (nr: number) => ({ [name]: `Plant ${nr}` });
      await store.apply(
        Array.from({ length: 150 }, (_, nr) => ({
          op: 'create',
          localId: `p${nr}`,
          parent: PLANTS.table,
          isA: [PLANTS.rowClass],
          set: set(nr),
        })),
      );
      const of = { property: PARENT, value: PLANTS.table };
      const all = await store.query({ ...of, pageSize: 110 });
      const second = await store.query({ ...of, page: 1, pageSize: 120 });
      const same = second.every(
        (each: string, i: number) => each === all[120 + i],
      );
      root.innerHTML = `<p>${all.length} ${second.length} ${same}</p>`;
    },
    [{ see: '150 30 true' }],
  );

  expect(report.tried).toBe('ok');
});

const SAVES: Uses = async ({ root, store }) => {
  root.innerHTML = '<button>Klaar</button><p></p>';

  root.querySelector('button')!.onclick = async () => {
    try {
      await store.newResource({
        parent: PLANTS.table,
        isA: [PLANTS.rowClass],
        propVals: { [name]: 'Varen', 'atomic:every': 'drie' },
      });
      root.querySelector('p')!.textContent = 'Bewaard';
    } catch {
      root.querySelector('p')!.textContent = 'Opslaan mislukte';
    }
  };
};

it('says that a write was refused when the app keeps that to itself', async () => {
  const report = await tryApp(SAVES, [{ press: 'Klaar' }, { see: 'Klaar' }]);

  expect(report.tried).toBe('failed');
  expect(report.steps.join('\n')).toMatch(
    /Atomic REFUSED store\.newResource, and the app caught the error: "Water om de zoveel dagen" takes a whole number, like 5, not "drie"/,
  );
});

it('says it in the automatic check too, without calling the app broken', async () => {
  const verdict = await checkView(known(), SAVES as View);

  expect(verdict).toMatchObject({
    verdict: 'renders',
    said: [
      expect.stringMatching(
        /^Pressing "Klaar" called store\.newResource, which Atomic REFUSED/,
      ),
    ],
  });
});

it('waits for a first draw that view() does not await', async () => {
  const app: Uses = async ({ root, store }) => {
    const draw = async () => {
      await store.query({ property: PARENT, value: PLANTS.table });
      await store.getColumns(PLANTS.rowClass);
      root.innerHTML = '<h1>Memory</h1><button>Start</button>';
    };

    void draw();
  };

  const verdict = await checkView(known(), app as View);

  expect(verdict).toMatchObject({
    verdict: 'renders',
    children: 2,
    pressed: 1,
  });
});

it('still says so when an app draws nothing at all', async () => {
  const verdict = await checkView(known(), (async () => undefined) as View);

  expect(verdict).toMatchObject({ verdict: 'renders', children: 0 });
});

it('says a refusal once when the app does not catch it', async () => {
  const report = await tryApp(
    async ({ root, store }) => {
      root.innerHTML = '<button>Zoek</button>';
      root.querySelector('button')!.onclick = () =>
        void store.query({ property: PARENT, value: undefined }).then();
    },
    [{ press: 'Zoek' }],
  );

  expect(report.steps.join('\n')).toContain('THREW');
  expect(report.steps.join('\n')).not.toContain('REFUSED');
});

it('fills in the form with the names that a person sees, or that a column has', async () => {
  const app: Uses = async ({ root, store }) => {
    await store.ui.list({ root });
  };

  const { labels, buttons } = formTexts([]);
  expect(buttons).toEqual({ save: 'Save', cancel: 'Cancel' });
  expect(labels[name]).toBe('Name');
  const of = {
    ...known(),
    labels: { [name]: 'Naam' },
    buttons: { save: 'Opslaan', cancel: 'Annuleren' },
  };
  const report = await tryView(of, app as View, [
    { press: 'Add Plant' },
    { type: 'Varen', into: 'Naam' },
    { press: 'Opslaan' },
    { see: 'Varen' },
    { press: 'Add Plant' },
    { type: 'Klimop', into: 'Name' },
    { press: 'Save' },
    { see: 'Klimop' },
  ]);

  expect(report.steps.join('\n')).not.toMatch(/not done|NOT/);
  expect(report.tried).toBe('ok');
});

it.each([
  [{ select: 'Soep' }],
  [{ select: 'Gang', option: 'Soep' }],
  [{ select: 'Soep', into: 'Gang' }],
  [{ choose: 'Soep' }],
  [{ type: 'Soep', into: 'Gang' }],
])('chooses from a list with %j', async step => {
  const report = await tryApp(
    async ({ root }) => {
      root.innerHTML =
        '<select aria-label="Gang"><option>Kies</option><option value="s">Soep</option></select><p></p>';

      root.querySelector('select')!.onchange = event => {
        root.querySelector('p')!.textContent =
          `Nu: ${(event.target as HTMLSelectElement).value}`;
      };
    },
    [step as object, { see: 'Nu: s' }],
  );

  expect(report.steps.join('\n')).not.toMatch(/not done|NOT/);
  expect(report.tried).toBe('ok');
});

const seating = (): CheckedApp => {
  const of = known();
  const PEOPLE = { table: 'atomic:people', rowClass: 'atomic:person' };
  of.data!.tables!.people = PEOPLE;
  of.resources[PEOPLE.table] = {
    [name]: 'Mensen',
    [classtype]: PEOPLE.rowClass,
  };
  of.resources[PEOPLE.rowClass] = {
    [name]: 'Mens',
    // Made before the table of plants, so it links to anything.
    [recommends]: [name, 'atomic:plant-of'],
  };
  of.resources['atomic:plant-of'] = column('Plant', urls.datatypes.atomicUrl);
  of.resources[PLANTS.rowClass][core.properties.constraints] = {
    'atomic:every': { minimum: 1, maximum: 31 },
  };

  return of;
};

it('refuses a number out of the range of its column, as Atomic does', async () => {
  const report = await tryView(
    seating(),
    (async ({ root, store }: any) => {
      for (const every of [0, 32, 31])
        await store
          .newResource({
            parent: PLANTS.table,
            isA: [PLANTS.rowClass],
            propVals: { [name]: 'Varen', 'atomic:every': every },
          })
          .then(
            (row: any) => root.append(`saved ${row.get('atomic:every')}. `),
            (e: Error) => root.append(`${e.message}. `),
          );
    }) as View,
    [{ see: 'saved 31' }],
  );

  expect(report.shows).toContain(
    'takes a number of at least 1 and of at most 31, not 0',
  );
  expect(report.shows).toContain('not 32');
  expect(report.shows).not.toMatch(/saved (0|32)/);
});

it('offers the rows for a link to anything, and says what links to a deleted one', async () => {
  const report = await tryView(
    seating(),
    (async ({ root, store }: any) => {
      const { tables } = await store.getData();

      for (const each of [tables.plants, tables.people]) {
        const place = root.appendChild(document.createElement('div'));
        await store.ui.list({ root: place, ...each });
      }
    }) as View,
    [
      { press: 'Add Plant' },
      { type: 'Varen', into: 'Name' },
      { press: 'Save' },
      { press: 'Add Mens' },
      { type: 'Oma', into: 'Name' },
      { type: 'Varen', into: 'Plant' },
      { press: 'Save' },
      { see: 'Oma' },
      { press: 'Delete Varen' },
    ],
  );

  expect(report.steps.join('\n')).not.toMatch(/not done|NOT/);
  expect(report.linksToGone).toContain(
    'Rows of "Mensen" still link to a row that was deleted.',
  );
});

it('finds the table of a class that is given alone', async () => {
  const report = await tryApp(
    async ({ root, store }) => {
      const { rowClass } = PLANTS;
      await store.newResource({
        parent: PLANTS.table,
        propVals: { [name]: 'Varen' },
        isA: [rowClass],
      });
      const rows = await store.getRows({ rowClass });
      root.append(`${rows.length} rij. `);
      await store
        .getRows({ rowClass: 'atomic:kind' })
        .catch((e: Error) => root.append(e.message));
    },
    [{ see: '1 rij' }, { see: 'getRows takes `{ table, rowClass }`' }],
  );

  expect(report.tried).toBe('ok');
});

it('shows a row by its values when `render` returns nothing, and says so', async () => {
  const log = vi.spyOn(console, 'error').mockReturnValue(undefined);
  const report = await tryApp(
    async ({ root, store }) => {
      await store.newResource({
        parent: PLANTS.table,
        isA: [PLANTS.rowClass],
        propVals: { [name]: 'Varen', 'atomic:every': 3 },
      });
      await store.ui.list({ root, render: () => null });
    },
    [{ see: 'Varen' }],
  );

  expect(report.tried).toBe('ok');
  expect(log.mock.calls.flat().join()).toContain('`render` returned nothing');
  log.mockRestore();
});

it.each([
  [false, true],
  [true, false],
])(
  'says when a field goes away while somebody types in it (focused again: %s)',
  async (focuses, isSaid) => {
    const report = await tryApp(
      async ({ root }) => {
        let people = '4';

        const draw = () => {
          root.innerHTML = `<input aria-label="Personen" value="${people}"><p>Voor ${people}</p>`;
          const input = root.querySelector('input')!;

          input.oninput = () => {
            people = input.value;
            // As after a question to the store.
            void Promise.resolve().then(() => {
              draw();
              if (focuses) root.querySelector('input')!.focus();
            });
          };
        };

        draw();
      },
      [{ type: '12', into: 'Personen' }, { see: 'Voor 12' }],
    );

    expect(report.tried).toBe('ok');
    expect(report.steps[0].includes('ONE character')).toBe(isSaid);
  },
);

it('leaves an app that goes on once the whole answer is there', async () => {
  const report = await tryApp(
    async ({ root }) => {
      root.innerHTML = '<input aria-label="3 x 4">';
      const input = root.querySelector('input')!;

      input.oninput = () => {
        if (input.value === '12') root.textContent = 'Goed!';
      };
    },
    [{ type: '12', into: '3 x 4' }, { see: 'Goed!' }],
  );

  expect(report.steps).toEqual([
    '1. type "12" into "3 x 4": done',
    '2. see "Goed!": there',
  ]);
});

it('goes on in the same one of two fields when the app draws them again', async () => {
  const report = await tryApp(
    async ({ root }) => {
      const given = ['', ''];

      const draw = () => {
        root.innerHTML = given
          .map(value => `<input aria-label="Aantal" value="${value}">`)
          .join('');
        root.append(`Samen: ${given.join(' en ')}`);
        root.querySelectorAll('input').forEach((input, i) => {
          input.oninput = () => {
            given[i] = input.value;
            draw();
          };
        });
      };

      draw();
    },
    [{ type: '12', into: 'Aantal (2)' }, { see: 'Samen: en 12' }],
  );

  expect(report.steps[0]).toContain('ONE character');
  expect(report.steps[1]).toBe('2. see "Samen: en 12": there');
});

it('says that a row was saved and is not on the screen', async () => {
  const report = await tryApp(
    async ({ root, store }) => {
      root.innerHTML = '<button>Voeg toe</button><ul></ul>';

      root.querySelector('button')!.onclick = async () => {
        await store.newResource({
          parent: PLANTS.table,
          isA: [PLANTS.rowClass],
          propVals: { [name]: 'Varen', 'atomic:kind': 'atomic:indoor' },
        });
        const rows = await store.getRows(PLANTS);
        // The option it has is a subject, not this name.
        root.querySelector('ul')!.textContent = rows
          .filter((row: any) => row.get('atomic:kind') === 'Binnen')
          .map((row: any) => row.title)
          .join();
      };
    },
    [{ press: 'Voeg toe' }, { press: 'Varen' }],
  );

  expect(report.tried).toBe('failed');
  expect(report.notShown).toContain('not on the screen at the end: "Varen"');

  const other = await tryApp(
    async ({ root, store }) => {
      root.innerHTML = '<button>Voeg toe</button>';
      root.querySelector('button')!.onclick = () =>
        store.newResource({
          parent: PLANTS.table,
          isA: [PLANTS.rowClass],
          propVals: { [name]: 'Varen' },
        });
    },
    [{ press: 'Voeg toe' }, { see: 'Topscores' }],
  );

  // It may be on another screen of the app.
  expect(other.tried).toBe('failed');
  expect(other).not.toHaveProperty('notShown');
});
