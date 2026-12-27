// @vitest-environment jsdom
// @wc-ignore-file
import { expect, it } from 'vitest';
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
