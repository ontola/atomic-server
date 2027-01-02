import { test, expect } from './fixtures';
import { ai, core } from '@tomic/lib';
import {
  before,
  contextMenuClick,
  currentDriveTitle,
  getCurrentSubject,
  newApp,
  openSubject,
  setAppSource,
  waitForSynced,
} from './test-utils';
import { sendChatMessage } from './ai-mock';
import { fakeOllama, useModel, type Call, type Reply } from './ollama-mock';
import type { Page } from '@playwright/test';

const CREATE: Call[] = [
  {
    name: 'create_app',
    arguments: {
      name: 'Schaak',
      emoji: '♟️',
      rowNameSingular: 'Zet',
      rowNamePlural: 'Zetten',
      columns: [{ name: 'Notatie', type: 'text' }],
    },
  },
  // In the same breath, and without a parent, as a local model does.
  {
    name: 'create_table',
    arguments: {
      name: 'Gespeelde partijen',
      columns: [
        { name: 'Tegenstander', type: 'text' },
        // An option without a letter or number has a shortname too.
        { name: 'Resultaat', type: 'select', options: ['1-0', '½-½'] },
      ],
    },
  },
];
const BROKEN = 'export async function view() { throw new Error("oeps"); }';
const WORKING = `export async function view({ root, store }) {
  const { tables } = await store.getData();
  const line = document.createElement('p');
  line.textContent = 'Bord klaar: ' + Object.keys(tables ?? {}).join(', ');
  root.append(line);
}`;
/** Two tables, and a button whose handler reads a field that is not there. */
const SAVES = `export async function view({ root, store }) {
  const moves = (await store.getData()).tables['zetten'];
  const games = (await store.getData()).tables['gespeelde-partijen'];
  const { notatie } = await store.getColumns(moves.rowClass);
  const { tegenstander, resultaat } = await store.getColumns(games.rowClass);
  const limits = (await store.getResource(games.rowClass)).get('https://atomicdata.dev/properties/constraints');
  const options = await store.getMany(limits[resultaat].enum);
  const nameOf = subject => options.find(option => option.subject === subject).title;
  const field = document.createElement('input');
  const button = document.createElement('button');
  const list = document.createElement('p');
  button.textContent = 'Opslaan';
  const draw = async () => {
    const all = [...await store.getRows(moves), ...await store.getRows(games)];
    list.textContent = 'Bewaard: ' + all.map(row => row.get(notatie) ?? row.get(tegenstander) + ' ' + row.get(resultaat).map(nameOf)).join(', ');
  };
  button.onclick = async () => {
    const text = field.waarde.trim();
    await store.newResource({ parent: moves.table, isA: [moves.rowClass], propVals: { [notatie]: text } });
    await store.newResource({ parent: games.table, isA: [games.rowClass], propVals: { [tegenstander]: 'Oma', [resultaat]: [options.find(option => option.title === '½-½').subject] } });
    await draw();
  };
  await draw();
  root.append(field, button, list);
}`;
/** Its rows are gone after a reload: it never asks for them. */
const FORGETS = SAVES.replace('field.waarde', 'field.value').replace(
  '  await draw();\n  root',
  '  root',
);
/** Moves things in the two ways a browser has, and listens to keys. */
const MOVES = `export async function view({ root }) {
  root.innerHTML = '<button aria-label="e2" id="a">x</button><div aria-label="e4" id="b" style="width:50px;height:50px"></div><div draggable="true" id="c">Gast</div><div id="d">Tafel</div><canvas></canvas><p id="out"></p>';
  const at = id => root.querySelector('#' + id);
  const say = text => at('out').append(text + '; ');
  at('a').onpointerdown = e => at('a').setPointerCapture(e.pointerId);
  at('a').onpointerup = e => say('naar ' + document.elementFromPoint(e.clientX, e.clientY)?.getAttribute('aria-label'));
  at('c').ondragstart = e => e.dataTransfer.setData('text', 'Gast');
  at('d').ondragover = e => e.preventDefault();
  at('d').ondrop = e => say(e.dataTransfer.getData('text') + ' zit');
  let strokes = 0;
  root.querySelector('canvas').onpointermove = e => { if (e.buttons === 1 && ++strokes === 3) say('getekend'); };
  document.addEventListener('keydown', e => say('toets ' + e.key));
}`;
/** Draws again only when the host says that a row was added. */
const HEARS = SAVES.replace('field.waarde', 'field.value').replace(
  '    await draw();\n  };',
  '  };\n  store.subscribe(games.table, draw);',
);
/** A recipe book of the ready-made list alone, once for each of its tables. */
const LISTS = `export async function view({ root, store }) {
  const { tables } = await store.getData();
  await store.ui.list({ root, ...tables.recepten });
  await store.ui.list({ root: root.appendChild(document.createElement('div')), ...tables.ingredienten });
}`;
/** A question of chance, against the clock, both from before the app opens. */
const QUIZ = `const ask = () => [1 + Math.floor(Math.random() * 10), 1 + Math.floor(Math.random() * 10)];
const first = ask();
const began = Date.now();
let tick;
const timer = setInterval(() => tick?.(), 1000);
export async function view({ root }) {
  let [a, b] = first;
  let left = 60;
  let good = 0;
  const line = document.createElement('p');
  const field = document.createElement('input');
  const button = document.createElement('button');
  button.textContent = 'Klaar';
  const draw = () => { line.textContent = left > 0 ? a + ' × ' + b + ' = ? Goed: ' + good : 'Tijd om, goed: ' + good; };
  button.onclick = () => { if (Number(field.value) === a * b) good++; [a, b] = ask(); draw(); };
  tick = () => { left = 60 - Math.round((Date.now() - began) / 1000); if (left <= 0) clearInterval(timer); draw(); };
  draw();
  root.append(line, field, button);
}`;
/** A drawing board in a column as high as the window: its box is the one part
 *  that can shrink. As a local model made it. */
const CUT_OFF = `export async function view({ root }) {
  root.innerHTML = '<style>.tb{display:flex;flex-direction:column;gap:14px;height:100%;box-sizing:border-box;overflow:auto}.tb .board{overflow:hidden}.tb canvas{display:block;width:100%;height:auto}</style><div class="tb"><div style="padding:60px">Titel</div><div class="board"><canvas width="1000" height="700"></canvas></div><div style="padding:140px">Kleuren</div></div>';
}`;
/** The same, whole. It draws over its own style, takes a column for an object,
 *  and asks for more rows at once than the host gives. */
const HABITS = `export async function view({ root, store }) {
  const { table, columns } = await store.getData();
  const notatie = columns.Notatie && columns.Notatie.property;
  let count = 'geen';
  try { count = (await store.query({ property: 'https://atomicdata.dev/properties/parent', value: table, pageSize: 200 })).length; } catch {}
  root.innerHTML = '<style>.pc{color:rgb(1, 2, 3)}.tb{display:flex;flex-direction:column;height:100%;overflow:auto}.board{overflow:hidden;flex-shrink:0}canvas{display:block;width:100%}</style>';
  root.innerHTML = '<div class="tb"><p class="pc"></p><div class="board"><canvas width="1000" height="700"></canvas></div></div>';
  root.querySelector('.pc').textContent = count + ' rijen, kolom ' + (notatie === columns.Notatie);
}`;
/** Two buttons made in HTML, of which only the second does something, and a
 *  style for a class that nothing gets. */
const INLINE = `export async function view({ root }) {
  root.innerHTML = '<style>.kaart { color: red }</style><button onclick="addGuest()">Gast</button><button>Tafel</button><p></p>';
  root.querySelectorAll('button')[1].onclick = () => { root.querySelector('p').textContent = 'Tafel erbij'; };
}`;
/** Saves an option that its column does not have. */
const REFUSED = `export async function view({ root, store }) {
  const games = (await store.getData()).tables['gespeelde-partijen'];
  const { tegenstander, resultaat } = await store.getColumns(games.rowClass);
  root.innerHTML = '<button>Opslaan</button><p></p>';
  root.querySelector('button').onclick = async () => {
    const said = await store.newResource({ parent: games.table, isA: [games.rowClass], propVals: { [tegenstander]: 'Oma', [resultaat]: [games.table] } }).then(() => 'Bewaard', e => 'Fout: ' + e.message);
    root.querySelector('p').textContent = said + ' Rijen: ' + (await store.getRows(games)).length;
  };
}`;
/** On a table that was there: a form that adds to the app's own rows, and a
 *  button that writes in that table, which the person is asked about. */
const ON_TABLE = (table: string, rowClass: string) =>
  `export async function view({ root, store }) {
  const plants = await store.getRows({ table: '${table}', rowClass: '${rowClass}' });
  const own = await store.getData();
  const name = 'https://atomicdata.dev/properties/name';
  const { notatie } = await store.getColumns(own.rowClass);
  root.innerHTML = '<p>Planten: ' + plants.map(p => p.title).join(', ') + '</p><form><input placeholder="Notitie" required><button>Bewaar</button></form><button>Water</button><output></output>';
  const say = text => { root.querySelector('output').textContent = text; };
  root.querySelector('form').addEventListener('submit', async event => {
    event.preventDefault();
    await store.newResource({ parent: own.table, isA: [own.rowClass], propVals: { [notatie]: root.querySelector('input').value } });
    say('Genoteerd: ' + (await store.getRows(own)).map(row => row.get(notatie)).join(', '));
  });
  root.querySelectorAll('button')[1].onclick = () => plants[0].set(name, plants[0].get(name) + ' nat').save().then(() => say('Bewaard: ' + plants[0].get(name)), e => say('Fout: ' + e.message));
}`;
/** Opens the form of a row that was there. */
const EDITS = (row: string) => `export async function view({ root, store }) {
  const button = document.createElement('button');
  button.textContent = 'Wijzig';
  button.onclick = async () => {
    try {
      if (await store.ui.form({ subject: '${row}' })) root.append('Bewaard');
    } catch (e) {
      root.append(e.message);
    }
  };
  root.append(button);
}`;

const appIn = (results: string[]) =>
  /"app":\s*"([^"]+)"/.exec(results.find(r => r.includes('"app":'))!)![1];
const update =
  (source: string) =>
  (results: string[]): Reply => ({
    calls: [
      {
        name: 'update_app',
        arguments: { app: appIn(results), source },
      },
    ],
  });

/** A drive no server hosts: what a free account has. */
async function openUnhostedDrive(page: Page) {
  const drive = await page.evaluate(async () => {
    const made = await window.store.createDrive('Zonder server', {
      personal: false,
      unhosted: true,
    });

    return made.subject;
  });
  await openSubject(page, drive);
  await page.getByRole('button', { name: 'Set as current drive' }).click();
  await expect(currentDriveTitle(page)).toHaveText('Zonder server');

  return drive;
}

/** The drive the server of the test hosts, once more, for the model. */
async function openDevDrive(page: Page) {
  const drive = await page.evaluate(() => window.store.getDrive()!);
  await page.reload();
  await expect(currentDriveTitle(page)).toHaveText('Dev drive');

  return drive;
}

const building = (page: Page) =>
  page.locator('main').getByText('This app is still being built');

const badge = (page: Page) =>
  page.getByRole('img', { name: 'Still being built' });

/** A table the person already has, with one row. */
const makePlants = (page: Page, drive: string) =>
  page.evaluate(async parent => {
    const p = 'https://atomicdata.dev/properties/';

    const make = async (
      isA: string,
      under: string,
      values: Record<string, string | string[]>,
    ) => {
      const made = await window.store.newResource({
        parent: under,
        isA,
        propVals: values,
      });
      await made.save();

      return made.subject;
    };

    const rowClass = await make(
      'https://atomicdata.dev/classes/Class',
      parent,
      {
        [`${p}shortname`]: 'plant',
        [`${p}description`]: 'Een plant',
        [`${p}recommends`]: [`${p}name`],
      },
    );
    const table = await make('https://atomicdata.dev/classes/Table', parent, {
      [`${p}name`]: 'Mijn planten',
      [`${p}classtype`]: rowClass,
    });
    const row = await make(rowClass, table, { [`${p}name`]: 'Monstera' });

    return { table, rowClass, row };
  }, drive);

/** A column for a file, in the rows of `rowClass`. */
const addFileColumn = (page: Page, drive: string, rowClass: string) =>
  page.evaluate(
    async ([parent, of]) => {
      const p = 'https://atomicdata.dev/properties/';
      const column = await window.store.newResource({
        parent,
        isA: 'https://atomicdata.dev/classes/Property',
        propVals: {
          [`${p}shortname`]: 'foto',
          [`${p}name`]: 'Foto',
          [`${p}description`]: 'Een foto',
          [`${p}datatype`]: 'https://atomicdata.dev/datatypes/atomicURL',
          [`${p}classtype`]: 'https://atomicdata.dev/classes/File',
        },
      });
      await column.save();
      const plant = await window.store.getResource(of);
      await plant.set(`${p}recommends`, [`${p}name`, column.subject]);
      await plant.save();

      return column.subject;
    },
    [drive, rowClass],
  );

/** The table of an app, with a date and a select, and one that links to it. */
const RECIPES: Call[] = [
  {
    name: 'create_app',
    arguments: {
      name: 'Kookboek',
      emoji: '🍲',
      rowNameSingular: 'Recept',
      rowNamePlural: 'Recepten',
      columns: [
        { name: 'Gemaakt', type: 'date' },
        { name: 'Soort', type: 'select', options: ['Soep', 'Taart'] },
      ],
    },
  },
];
const INGREDIENTS = (results: string[]): Reply => ({
  calls: [
    {
      name: 'create_table',
      arguments: {
        name: 'Ingredienten',
        columns: [
          {
            name: 'Recept',
            type: 'relation',
            targetClass: /"rowClass":\s*"([^"]+)"/.exec(results.join())![1],
          },
        ],
      },
    },
  ],
});

/** What Atomic itself asks, outside the frame of the app. */
const questionOf = (page: Page) =>
  page.getByRole('dialog', {
    name: /^Let Schaak (read and )?change Mijn planten\?$/,
  });

/** What is directly in `parent`, by name. */
/** Counts its rows, and how often it was told of them. */
const FOLLOWS = `export async function view({ root, store }) {
  root.innerHTML = '<p>Rijen: 0</p><p></p><div></div>';
  const [count, drawn, place] = root.children;
  let times = 0;
  await store.ui.list({
    root: place,
    onChange: rows => {
      count.textContent = 'Rijen: ' + rows.length;
      drawn.textContent = 'Getekend: ' + ++times;
    },
  });
}`;

/** Makes the row `title` in the table of an app, calls it `to`, or deletes it
 *  without. */
async function changeRow({
  app,
  title,
  to,
}: {
  app: string;
  title: string;
  to?: string;
}) {
  const p = 'https://atomicdata.dev/properties/';
  const inside = async (value: string) =>
    Promise.all(
      (
        (await window.store.queryLocalDb({ property: `${p}parent`, value }))
          ?.subjects ?? []
      ).map(subject => window.store.getResource(subject)),
    );
  const table = (await inside(app)).find(each => each.get(`${p}classtype`))!;
  const row = (await inside(table.subject)).find(
    each => each.get(`${p}name`) === title,
  );

  if (!row) {
    const made = await window.store.newResource({
      parent: table.subject,
      isA: table.get(`${p}classtype`) as string,
      propVals: { [`${p}name`]: title },
    });
    await made.save();
  } else if (to === undefined) {
    await row.destroy();
  } else {
    await row.set(`${p}name`, to);
    await row.save();
  }
}

const namesIn = (page: Page, parent: string) =>
  page.evaluate(
    async ({ property, value }) => {
      const store = window.store;
      const found = await store.queryLocalDb({ property, value });

      return Promise.all(
        (found?.subjects ?? []).map(
          async s => (await store.getResource(s)).title,
        ),
      );
    },
    { property: core.properties.parent, value: parent },
  );

test.describe('an app the assistant builds', () => {
  // Each builds an app and waits for it to be checked in a frame of its own.
  test.slow();
  test.beforeEach(before);

  test('is followed, says it is being built, and opens when it works', async ({
    page,
  }) => {
    const model = await fakeOllama([
      () => ({ calls: CREATE }),
      results => ({
        calls: [
          // Asked again, and one that fails halfway.
          CREATE[1],
          {
            name: 'create_table',
            arguments: {
              name: 'Openingen',
              columns: [{ name: 'Code', type: 'text' }],
              rows: [{ 'Bestaat niet': 1 }],
            },
          },
          ...update(BROKEN)(results).calls!,
        ],
      }),
      update(WORKING),
      () => ({ text: 'Klaar.' }),
    ]);

    try {
      await useModel(page, model.url);
      const drive = await openUnhostedDrive(page);
      await sendChatMessage(page, 'Maak een schaak-app');
      await model.next();

      // Taken there, before there is any code.
      await expect(building(page)).toBeVisible({ timeout: 20_000 });
      await expect(
        page.locator('main').getByRole('heading', { name: 'Schaak' }),
      ).toBeVisible();
      await expect(badge(page)).toBeVisible();
      const app = await getCurrentSubject(page);

      // Code that breaks is not shown.
      await model.next();
      await expect.poll(() => model.requests.length).toBe(3);
      const answers = model.requests[2].messages
        .slice(-3)
        .map(m => m.content)
        .join();
      expect(answers).toContain('nothing was made');
      expect(answers).toContain('Bestaat niet');
      expect(answers).toContain('oeps');
      await expect(building(page)).toBeVisible();
      await expect(page.locator('main iframe')).toHaveCount(0);

      // Code that works opens by itself, and finds both tables.
      await model.next();
      await expect(
        page.locator('main').frameLocator('iframe').getByText('Bord klaar'),
      ).toContainText('zetten, gespeelde-partijen', { timeout: 20_000 });
      await expect(badge(page)).toHaveCount(0);
      await model.next();
      await expect(page.getByText('Klaar.')).toBeVisible();

      const inApp = await namesIn(page, app);
      expect(inApp).toContain('Zetten');
      expect(inApp.filter(n => n === 'Gespeelde partijen')).toHaveLength(1);
      expect(inApp).not.toContain('Openingen');
      expect(await namesIn(page, drive)).not.toContain('Gespeelde partijen');
      expect(model.requests.map(r => r.options?.num_ctx)).toEqual(
        Array(4).fill(65_536),
      );
    } finally {
      model.close();
    }
  });

  test('has its buttons tried before it opens, and is fixed with a small edit', async ({
    page,
    browserDiagnostics,
  }) => {
    // The mistake in the app, once: in the check, not in front of anyone.
    browserDiagnostics.expect(
      'pageerror',
      /Cannot read properties of undefined \(reading 'trim'\)/,
      'the button of the first version is broken',
    );
    const edit =
      (old: string) =>
      (results: string[]): Reply => ({
        calls: [
          {
            name: 'update_app',
            arguments: {
              app: appIn(results),
              edits: [{ old, new: 'field.value' }],
            },
          },
        ],
      });
    const model = await fakeOllama([
      () => ({ calls: CREATE }),
      // The option as the assistant was given it: a short ref.
      results => {
        const option = /"title":\s*"½-½",\s*"subject":\s*"(#[^"]+)"/.exec(
          results.join(),
        )![1];

        return update(
          SAVES.replace(
            "options.find(option => option.title === '½-½').subject",
            `'${option}'`,
          ),
        )(results);
      },
      edit('field.nergens'),
      edit('field.waarde'),
      () => ({ text: 'Klaar.' }),
    ]);

    const answer = async (request: number) => {
      await expect
        .poll(() => model.requests.length, { timeout: 30_000 })
        .toBe(request + 1);

      return model.requests[request].messages.at(-1)!.content;
    };

    try {
      await useModel(page, model.url);
      await openUnhostedDrive(page);
      await sendChatMessage(page, 'Maak een schaak-app');
      await model.next();
      await expect(building(page)).toBeVisible({ timeout: 20_000 });

      // It opens, so only pressing its button shows what is wrong.
      await model.next();
      const failed = await answer(2);
      expect(failed).toContain('"ran":"failed"');
      expect(failed).toContain('Pressing \\"Opslaan\\" threw');
      expect(failed).toContain("reading 'trim'");
      expect(failed).toContain('Opslaan Bewaard:');
      await expect(building(page)).toBeVisible();

      await model.next();
      expect(await answer(3)).toContain('is not in the source');
      await model.next();
      expect(await answer(4)).toContain('"ran":"ok"');

      const frame = page.locator('main').frameLocator('iframe');
      // What the check saved is gone.
      await expect(frame.getByText('Bewaard:')).toHaveText('Bewaard:', {
        timeout: 20_000,
      });
      await frame.getByRole('textbox').fill('e4');
      await frame.getByRole('button', { name: 'Opslaan' }).click();
      await expect(frame.getByText('Bewaard:')).toHaveText(
        'Bewaard: e4, Oma ½-½',
      );
      await model.next();
      await expect(page.getByText('Klaar.')).toBeVisible();
    } finally {
      model.close();
    }
  });

  test('is tried the way a person would use it, and opened again', async ({
    page,
  }) => {
    // In one breath with the code: the new code is what is tried.
    const updateAndTry =
      (source: string, steps: object[]) =>
      (results: string[]): Reply => ({
        calls: [
          ...update(source)(results).calls!,
          { name: 'try_app', arguments: { app: appIn(results), steps } },
        ],
      });
    const saveAndLook = [
      { type: 'e4' },
      { press: 'Opslaan' },
      { reopen: true },
      { see: 'e4, Oma ½-½' },
    ];
    const model = await fakeOllama([
      () => ({ calls: CREATE }),
      updateAndTry(HEARS, [
        saveAndLook[0],
        { ...saveAndLook[1], see: 'e4, Oma ½-½' },
        ...saveAndLook.slice(2),
      ]),
      updateAndTry(FORGETS, saveAndLook),
      updateAndTry(MOVES, [
        { drag: 'e2', to: 'e4', see: 'naar e4' },
        { drag: 'Gast', to: 'Tafel', see: 'Gast zit' },
        { drag: 'canvas', see: 'getekend' },
        { key: 'Enter', see: 'toets Enter' },
        { press: 'Schaakmat' },
        { see: 'nooit' },
      ]),
      () => ({ text: 'Klaar.' }),
    ]);

    const tried = async (request: number) => {
      await expect
        .poll(() => model.requests.length, { timeout: 40_000 })
        .toBe(request + 1);

      return JSON.parse(model.requests[request].messages.at(-1)!.content);
    };

    try {
      await useModel(page, model.url);
      await openUnhostedDrive(page);
      await sendChatMessage(page, 'Maak een schaak-app');
      await model.next();
      await model.next();

      const saved = {
        Zetten: { rows: 1, values: [{ Notatie: 'e4' }] },
        'Gespeelde partijen': {
          rows: 1,
          values: [{ Tegenstander: 'Oma', Resultaat: '½-½' }],
        },
      };
      expect(await tried(2)).toEqual({
        tried: 'ok',
        steps: [
          '1. type "e4": done',
          '2. press "Opslaan": done',
          '3. see "e4, Oma ½-½": there',
          '4. reopen: done',
          '5. see "e4, Oma ½-½": there',
        ],
        shows: 'Opslaan Bewaard: e4, Oma ½-½',
        saved,
        // Once, of an app that works: what a person may still miss in it.
        again: expect.stringContaining('the second'),
        notSeen: expect.stringContaining(
          'changing or deleting a row of "Zetten"',
        ),
        note: expect.stringContaining('there is nothing to clean up'),
      });

      await model.next();
      const forgets = await tried(3);
      expect(forgets).toMatchObject({ tried: 'failed', saved });
      expect(forgets.steps.at(-1)).toBe(
        '4. see "e4, Oma ½-½": NOT there. The app shows: Opslaan',
      );

      await model.next();
      const moves = await tried(4);
      expect(moves.steps).toEqual([
        '1. drag "e2" to "e4": done',
        '2. see "naar e4": there',
        '3. drag "Gast" to "Tafel": done',
        '4. see "Gast zit": there',
        '5. drag "canvas": done',
        '6. see "getekend": there',
        '7. key "Enter": done',
        '8. see "toets Enter": there',
        expect.stringMatching(
          /^9\. press "Schaakmat": not done, there is nothing called "Schaakmat"\. What can be pressed: "e2"/,
        ),
        'Stopped here: 1 more not tried.',
      ]);

      // Nothing of it was saved for real.
      await model.next();
      await expect(page.getByText('Klaar.')).toBeVisible();
      const app = await getCurrentSubject(page);
      const rows = await page.evaluate(async value => {
        const property = 'https://atomicdata.dev/properties/parent';
        const under = async (subject: string) =>
          (await window.store.queryLocalDb({ property, value: subject }))
            ?.subjects ?? [];

        return Promise.all((await under(value)).map(under));
      }, app);
      const names = await namesIn(page, app);
      expect(names).toContain('Zetten');
      expect(rows[names.indexOf('Zetten')]).toEqual([]);
    } finally {
      model.close();
    }
  });

  test('hears that a drawing board is cut off, and keeps a style it draws over', async ({
    page,
  }) => {
    const model = await fakeOllama([
      () => ({ calls: CREATE }),
      update(CUT_OFF),
      update(HABITS),
      () => ({ text: 'Klaar.' }),
    ]);

    try {
      await useModel(page, model.url);
      await openUnhostedDrive(page);
      await sendChatMessage(page, 'Maak een tekenbord');
      await model.next();
      await model.next();

      const answer = async (request: number) => {
        await expect
          .poll(() => model.requests.length, { timeout: 40_000 })
          .toBe(request + 1);

        return model.requests[request].messages.map(m => m.content);
      };

      const made = await answer(1);
      expect(
        JSON.parse(made.find(each => each.includes('"rowClass"'))!).columns,
      ).toEqual({
        name: 'https://atomicdata.dev/properties/name',
        Notatie: expect.any(String),
      });
      expect(JSON.parse((await answer(2)).at(-1)!)).toMatchObject({
        ran: 'failed',
        error: expect.stringMatching(
          /^Of the canvas, \d+ px high, only \d+ px can be seen in a window of 600 px.*Give "\.board" `flex-shrink: 0`/,
        ),
      });

      await model.next();
      expect(JSON.parse((await answer(3)).at(-1)!)).toMatchObject({
        ran: 'ok',
      });
      await model.next();
      const line = page
        .locator('main')
        .frameLocator('iframe')
        .getByText('0 rijen, kolom true');
      await expect(line).toBeVisible({ timeout: 20_000 });
      await expect(line).toHaveCSS('color', 'rgb(1, 2, 3)');
    } finally {
      model.close();
    }
  });

  test('hears that a handler in the HTML never runs, and keeps no row that was refused', async ({
    page,
    browserDiagnostics,
  }) => {
    browserDiagnostics.expect(
      'error',
      /inline event handler/,
      'the browser refuses the onclick in the HTML of the first version',
      10,
      undefined,
      { optional: true },
    );
    const model = await fakeOllama([
      () => ({ calls: CREATE }),
      results => ({
        calls: [
          ...update(INLINE)(results).calls!,
          {
            name: 'try_app',
            arguments: {
              app: appIn(results),
              steps: [{ press: 'Gast' }, { press: 'Tafel', see: 'erbij' }],
            },
          },
        ],
      }),
      update(REFUSED),
      () => ({ text: 'Klaar.' }),
    ]);

    try {
      await useModel(page, model.url);
      await openUnhostedDrive(page);
      await sendChatMessage(page, 'Maak een schaak-app');
      await model.next();
      await expect(building(page)).toBeVisible({ timeout: 20_000 });
      await model.next();
      await expect
        .poll(() => model.requests.length, { timeout: 40_000 })
        .toBe(3);
      const [checked, tried] = model.requests[2].messages
        .slice(-2)
        .map(m => JSON.parse(m.content));
      const never = expect.stringContaining(
        'onclick="addGuest()" in HTML never runs',
      );
      expect(checked).toMatchObject({
        ran: 'failed',
        error: never,
        style: expect.stringContaining('".kaart", but no element had'),
      });
      expect(tried).toMatchObject({
        tried: 'failed',
        steps: [
          never,
          '1. press "Gast": done (but its onclick="…" in the HTML never runs)',
          '2. press "Tafel": done',
          '3. see "erbij": there',
        ],
      });

      await model.next();
      const frame = page.locator('main').frameLocator('iframe');
      const save = frame.getByRole('button', { name: 'Opslaan' });
      await save.click({ timeout: 20_000 });
      await expect(frame.getByText('Rijen: 0')).toContainText(
        'Fout: Value for resultaat breaks enum',
      );
      await model.next();
      await expect(page.getByText('Klaar.')).toBeVisible();
      await page.reload();
      await save.click({ timeout: 30_000 });
      await expect(frame.getByText('Rijen: 0')).toContainText('Fout:');
    } finally {
      model.close();
    }
  });

  test('sees made-up rows of a table that was there, and its form works', async ({
    page,
  }) => {
    const tryIt = (results: string[]): Reply => ({
      calls: [
        ...update(ON_TABLE(plants.table, plants.rowClass))(results).calls!,
        {
          name: 'try_app',
          arguments: {
            app: appIn(results),
            steps: [
              { see: 'Planten: Example 1' },
              { type: 'text', into: 'Notitie', text: 'droog' },
              { press: 'Bewaar', see: 'Genoteerd: droog' },
              { press: 'Water', see: 'Bewaard: Example 1 nat' },
            ],
          },
        },
      ],
    });
    let plants = { table: '', rowClass: '', row: '' };
    const model = await fakeOllama([
      () => ({ calls: CREATE.slice(0, 1) }),
      tryIt,
      () => ({ text: 'Klaar.' }),
    ]);

    try {
      await useModel(page, model.url);
      const drive = await openUnhostedDrive(page);
      plants = await makePlants(page, drive);
      await sendChatMessage(page, 'Maak een app bij Mijn planten');
      await model.next();
      await expect(building(page)).toBeVisible({ timeout: 20_000 });
      await model.next();
      await expect
        .poll(() => model.requests.length, { timeout: 40_000 })
        .toBe(3);
      const answers = model.requests[2].messages.slice(-2).map(m => m.content);
      const [checked, tried] = answers.map(each => JSON.parse(each));
      const madeUp = expect.stringContaining('"Mijn planten" are made up');
      expect(checked).toMatchObject({
        ran: 'ok',
        madeUp,
        // Its button was pressed with nothing in the field.
        said: expect.arrayContaining([
          expect.stringContaining('told the person: Notitie: '),
        ]),
      });
      expect(tried).toMatchObject({
        tried: 'ok',
        madeUp,
        saved: { Zetten: { rows: 1, values: [{ Notatie: 'droog' }] } },
        asksUser: expect.stringContaining('"Mijn planten"'),
      });
      expect(answers.join()).not.toContain('Monstera');
      await model.next();

      // The table is not the app's, and the check saw it change a row: one
      // question for both.
      const question = questionOf(page);
      await expect(question).toContainText('read and change Mijn planten?', {
        timeout: 20_000,
      });
      await question
        .getByRole('button', { name: 'Allow', exact: true })
        .click();

      // For the person: their own row, and the same form.
      const frame = page.locator('main').frameLocator('iframe');
      await expect(frame.getByText('Planten: Monstera')).toBeVisible({
        timeout: 20_000,
      });
      await frame.getByPlaceholder('Notitie').fill('nat');
      await frame.getByPlaceholder('Notitie').press('Enter');
      await expect(frame.getByText('Genoteerd: nat')).toBeVisible();
      await frame.getByRole('button', { name: 'Water' }).click();
      await expect(frame.getByText('Bewaard: Monstera nat')).toBeVisible();
      await expect(page.getByRole('dialog')).toHaveCount(0);
    } finally {
      model.close();
    }
  });

  for (const hosted of [false, true])
    test(`asks once before it reads and changes a table that was there, on ${hosted ? 'a hosted drive' : 'a drive no server hosts'}`, async ({
      page,
    }) => {
      let plants = { table: '', rowClass: '', row: '' };
      const model = await fakeOllama([
        () => ({ calls: CREATE.slice(0, 1) }),
        results => update(ON_TABLE(plants.table, plants.rowClass))(results),
        () => ({ text: 'Klaar.' }),
      ]);

      const inTable = (property: string) =>
        page.evaluate(
          async ([subject, of]) => {
            const resource = await window.store.getResource(subject);

            return JSON.stringify(resource.get(of) ?? null);
          },
          [
            property === core.properties.name ? plants.row : plants.table,
            property,
          ],
        );

      try {
        await useModel(page, model.url);
        const drive = hosted
          ? await openDevDrive(page)
          : await openUnhostedDrive(page);
        plants = await makePlants(page, drive);
        await sendChatMessage(page, 'Maak een app bij Mijn planten');
        for (let i = 0; i < 3; i++) await model.next();
        await expect(page.getByText('Klaar.')).toBeVisible({ timeout: 40_000 });

        const frame = page.locator('main').frameLocator('iframe');
        const water = frame.getByRole('button', { name: 'Water' });
        const question = questionOf(page);

        const writers = await inTable(core.properties.write);

        // It reads the table as it opens. No: it gets nothing of it.
        await expect(question).toContainText('read and change Mijn planten?', {
          timeout: 20_000,
        });
        await expect(question).toContainText('add, change and delete rows');
        await question.getByRole('button', { name: "Don't allow" }).click();
        await expect(question).toBeHidden();
        await expect(frame.getByText('Planten:')).toHaveCount(0);
        expect(await inTable(core.properties.write)).toBe(writers);

        // Opened again and a yes: that is all it asks.
        await page.reload();
        await question
          .getByRole('button', { name: 'Allow', exact: true })
          .click({ timeout: 30_000 });
        await expect(frame.getByText('Planten: Monstera')).toBeVisible();
        await water.click();
        await expect(frame.getByText('Bewaard: Monstera nat')).toBeVisible();
        await expect(question).toBeHidden();
        expect(await inTable(core.properties.write)).not.toBe(writers);

        // Not asked again, and the row was kept.
        await page.reload();
        await expect(frame.getByText('Planten: Monstera nat')).toBeVisible({
          timeout: 30_000,
        });
        await water.click();
        await expect(
          frame.getByText('Bewaard: Monstera nat nat'),
        ).toBeVisible();

        // Taken back where the person finds the rest of the app.
        await contextMenuClick('appAccess', page);
        const tables = page
          .getByRole('dialog')
          .filter({ hasText: 'What “Schaak” can read and change' });
        await expect(tables.getByText('Mijn planten')).toBeVisible();
        await tables.getByRole('button', { name: 'Remove access' }).click();
        await expect(tables.getByText('Only its own data.')).toBeVisible();
        await tables.getByRole('button', { name: 'Close' }).first().click();
        // Asked as if for the first time, and refused without a yes.
        await water.click();
        await question.getByRole('button', { name: "Don't allow" }).click();
        const refused = frame.getByText('Fout: The user does not let this app');
        await expect(refused).toBeVisible();
        await water.click();
        await expect(refused).toBeVisible();
        await expect(question).toBeHidden();
        expect(await inTable(core.properties.name)).toBe('"Monstera nat nat"');
        expect(JSON.parse(await inTable(core.properties.write)) ?? []).toEqual(
          JSON.parse(writers) ?? [],
        );
      } finally {
        model.close();
      }
    });

  for (const hosted of [false, true])
    test(`lists rows that can be added, changed and deleted, on ${hosted ? 'a hosted drive' : 'a drive no server hosts'}`, async ({
      page,
    }) => {
      const tryIt = (results: string[]): Reply => ({
        calls: [
          ...update(LISTS)(results).calls!,
          {
            name: 'try_app',
            arguments: {
              app: appIn(results),
              steps: [
                { press: 'Add Recept' },
                { type: 'Erwtensoep', into: 'Name' },
                { type: '2026-12-26', into: 'Gemaakt' },
                { type: 'Soep', into: 'Soort' },
                { press: 'Save', see: 'Dec 26, 2026' },
                { press: 'Add Ingredienten' },
                { type: 'Erwten', into: 'Name' },
                { type: 'Erwtensoep', into: 'Recept' },
                { press: 'Save', see: 'Recept: Erwtensoep' },
                { press: 'Edit Erwtensoep' },
                { type: 'Snert', into: 'Name' },
                { press: 'Save', see: 'Snert' },
                { press: 'Delete Erwten' },
                { reopen: true },
                { see: 'Snert' },
              ],
            },
          },
        ],
      });
      const model = await fakeOllama([
        () => ({ calls: RECIPES }),
        INGREDIENTS,
        tryIt,
        () => ({ text: 'Klaar.' }),
      ]);

      try {
        await useModel(page, model.url);
        if (hosted) await openDevDrive(page);
        else await openUnhostedDrive(page);
        await sendChatMessage(page, 'Maak een kookboek');
        for (let i = 0; i < 4; i++) await model.next();
        await expect(page.getByText('Klaar.')).toBeVisible({ timeout: 60_000 });

        const [checked, tried] = model.requests[3].messages
          .slice(-2)
          .map(m => JSON.parse(m.content));
        expect(checked).toMatchObject({ ran: 'ok' });
        expect(tried).toMatchObject({
          tried: 'ok',
          saved: {
            Recepten: {
              rows: 1,
              values: [{ name: 'Snert', Gemaakt: '2026-12-26', Soort: 'Soep' }],
            },
            Ingredienten: 'no rows',
          },
        });
        // An ingredient was not changed, and the list has a button for that.
        expect(tried).not.toHaveProperty('notSeen');
        expect(tried).not.toHaveProperty('seen');

        // The same for the person, in Atomic's own form.
        const frame = page.locator('main').frameLocator('iframe');
        const dialog = page.getByRole('dialog');
        await expect(frame.getByText('Nothing here yet.')).toHaveCount(2, {
          timeout: 20_000,
        });
        await frame.getByRole('button', { name: 'Add Recept' }).click();
        await expect(
          dialog.getByRole('heading', { name: 'New Recept' }),
        ).toBeVisible();
        await expect(dialog.getByText('Advanced')).toHaveCount(0);
        await dialog.getByLabel('Name').fill('Erwtensoep');
        await dialog.getByLabel('Gemaakt').fill('2026-12-26');
        await dialog.getByLabel('Soort').selectOption('Soep');
        await dialog.getByRole('button', { name: 'Save' }).click();
        await expect(dialog).toHaveCount(0);
        const recipe = frame.getByRole('listitem').filter({
          hasText: 'ErwtensoepGemaakt',
        });
        await expect(recipe).toContainText('Gemaakt: Dec 26, 2026');
        await expect(recipe).toContainText('Soort: Soep');

        await frame.getByRole('button', { name: 'Add Ingredient' }).click();
        await dialog.getByLabel('Name').fill('Erwten');
        await dialog.getByLabel('Recept').click();
        // The field of the picker is outside the dialog, and has the focus.
        await page.keyboard.type('Erwt');
        await page
          .getByTestId('searchbox-results')
          .getByText('Erwtensoep', { exact: true })
          .first()
          .click();
        await dialog.getByRole('button', { name: 'Save' }).click();
        await expect(frame.getByText('Recept: Erwtensoep')).toBeVisible();

        // Cancelled: nothing changed. Saved with Enter: it did.
        const edit = frame.getByRole('button', { name: 'Edit Erwtensoep' });
        await edit.click();
        await dialog.getByLabel('Name').fill('Vergissing');
        await dialog.getByRole('button', { name: 'Cancel' }).click();
        await expect(recipe).toBeVisible();
        await edit.click();
        await expect(dialog.getByLabel('Name')).toHaveValue('Erwtensoep');
        await dialog.getByLabel('Name').fill('Snert');
        await dialog.getByLabel('Name').press('Enter');
        await expect(dialog).toHaveCount(0);
        // Also where another row links to it.
        await expect(frame.getByText('Snert')).toHaveCount(2);

        await page.reload();
        await expect(frame.getByText('Snert')).toHaveCount(2, {
          timeout: 30_000,
        });
        await frame.getByRole('button', { name: 'Delete Snert' }).click();
        await dialog.getByRole('button', { name: /Confirm|OK|Delete/ }).click();
        await expect(
          frame.getByRole('button', { name: 'Edit Snert' }),
        ).toHaveCount(0);
      } finally {
        model.close();
      }
    });

  for (const hosted of [false, true])
    test(`shows what is added, changed and deleted outside the app, on ${hosted ? 'a hosted drive' : 'a drive no server hosts'}`, async ({
      page,
      context,
    }) => {
      if (!hosted) await openUnhostedDrive(page);
      await newApp(page);
      const app = await getCurrentSubject(page);
      await setAppSource(page, FOLLOWS);
      await page.reload();
      const frame = page.locator('main').frameLocator('iframe');
      await expect(frame.getByText('Rijen: 0')).toBeVisible({
        timeout: 30_000,
      });

      const change = (from: Page, title: string, to?: string) =>
        from.evaluate(changeRow, { app, title, to });
      const shows = (rows: number, title: string) =>
        Promise.all([
          expect(frame.getByText(`Rijen: ${rows}`)).toBeVisible(),
          expect(
            frame.getByRole('button', { name: `Edit ${title}` }),
          ).toHaveCount(rows > 0 ? 1 : 0),
        ]);

      const places = [page];

      // Tabs hear of each other's changes through the server. Without one, no
      // part of Atomic shows them before it is opened again.
      if (hosted) {
        const other = await context.newPage();
        await other.goto(page.url());
        await expect(currentDriveTitle(other)).toHaveText('Dev drive', {
          timeout: 30_000,
        });
        places.push(other);
      }

      for (const from of places) {
        await change(from, 'Soep', 'Soep');
        await shows(1, 'Soep');
        await change(from, 'Soep', 'Snert');
        await shows(1, 'Snert');
        await change(from, 'Snert');
        await shows(0, 'Snert');
      }

      // Drawing it reads the rows, and that is no change.
      const drawn = () => frame.getByText('Getekend:').textContent();
      // What was still on its way of the last change.
      await page.waitForTimeout(1500);
      const times = await drawn();
      await page.waitForTimeout(2000);
      expect(await drawn()).toBe(times);
    });

  for (const hosted of [false, true])
    test(`keeps a file that was added in the form of a row, on ${hosted ? 'a hosted drive' : 'a drive no server hosts'}`, async ({
      page,
    }) => {
      let row = '';
      const model = await fakeOllama([
        () => ({ calls: CREATE.slice(0, 1) }),
        results => update(EDITS(row))(results),
        () => ({ text: 'Klaar.' }),
      ]);

      try {
        await useModel(page, model.url);
        const drive = hosted
          ? await openDevDrive(page)
          : await openUnhostedDrive(page);
        const plants = await makePlants(page, drive);
        row = plants.row;
        const photo = await addFileColumn(page, drive, plants.rowClass);
        await sendChatMessage(page, 'Maak een app bij Mijn planten');
        for (let i = 0; i < 3; i++) await model.next();
        await expect(page.getByText('Klaar.')).toBeVisible({ timeout: 40_000 });

        const frame = page.locator('main').frameLocator('iframe');
        const edit = frame.getByRole('button', { name: 'Wijzig' });
        const dialog = page.getByRole('dialog');
        await edit.click({ timeout: 20_000 });
        await dialog
          .getByRole('button', { name: 'Allow', exact: true })
          .click();
        await expect(
          dialog.getByRole('heading', { name: 'Edit Monstera' }),
        ).toBeVisible();
        await dialog.getByLabel('Name').fill('Monstera deliciosa');
        await dialog.getByRole('button', { name: 'Select File' }).click();
        await page.getByLabel('Upload', { exact: true }).setInputFiles({
          name: 'blad.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from('een blad'),
        });
        await expect(dialog.getByText('blad.txt')).toBeVisible();
        await expect(dialog.getByText('Preparing file…')).toHaveCount(0);
        await dialog.getByRole('button', { name: 'Save' }).click();
        await expect(frame.getByText('Bewaard')).toBeVisible();

        const kept = () =>
          page.evaluate(
            async ([subject, property]) => {
              const plant = await window.store.getResource(subject);
              const file = await window.store.getResource(
                String(plant.get(property)),
              );

              return {
                plant: plant.title,
                file: file.title,
                isUnderRow:
                  file.get('https://atomicdata.dev/properties/parent') ===
                  subject,
              };
            },
            [row, photo],
          );
        const all = {
          plant: 'Monstera deliciosa',
          file: 'blad.txt',
          isUnderRow: true,
        };
        await expect.poll(kept).toEqual(all);
        if (hosted) await waitForSynced(page);

        await page.reload();
        await edit.click({ timeout: 30_000 });
        await expect(dialog.getByText('blad.txt')).toBeVisible();
        expect(await kept()).toEqual(all);
      } finally {
        model.close();
      }
    });

  test('can be answered when it asks something else each time, against the clock', async ({
    page,
  }) => {
    const tryIt =
      (steps: (results: string[]) => object[]) =>
      (results: string[]): Reply => ({
        calls: [
          {
            name: 'try_app',
            arguments: { app: appIn(results), steps: steps(results) },
          },
        ],
      });

    const answer = (results: string[]) => {
      const [, a, b] = /(\d+) × (\d+) = \? Goed: 0/.exec(results.at(-1)!)!;

      return Number(a) * Number(b);
    };

    const model = await fakeOllama([
      () => ({ calls: CREATE }),
      update(QUIZ),
      tryIt(() => [{ press: 'Klaar' }]),
      tryIt(() => [{ press: 'Bestaat niet' }]),
      tryIt(results => [
        { type: String(answer(results)), press: 'Klaar' },
        { see: 'Goed: 1' },
        { wait: 65 },
        { see: 'Tijd om, goed: 1' },
      ]),
      () => ({ text: 'Klaar.' }),
    ]);

    const results = async (request: number) => {
      await expect
        .poll(() => model.requests.length, { timeout: 40_000 })
        .toBe(request + 1);

      return JSON.parse(model.requests[request].messages.at(-1)!.content);
    };

    try {
      await useModel(page, model.url);
      await openUnhostedDrive(page);
      await sendChatMessage(page, 'Maak een tafeltoets');
      for (let i = 0; i < 4; i++) await model.next();

      // It stopped, but the question can be read.
      expect((await results(4)).shows).toMatch(/\d+ × \d+ = \? Goed: 0/);
      await model.next();
      expect(await results(5)).toMatchObject({
        tried: 'ok',
        steps: expect.arrayContaining([
          '3. see "Goed: 1": there',
          '4. wait "65": done',
          '5. see "Tijd om, goed: 1": there',
        ]),
      });
      await model.next();
      await expect(page.getByText('Klaar.')).toBeVisible();
    } finally {
      model.close();
    }
  });

  test('shows a new version by itself, unless somebody is typing in it', async ({
    page,
  }) => {
    const version = (n: number) =>
      update(`export async function view({ root, store }) {
        const columns = await store.getColumns((await store.getData()).rowClass);
        root.innerHTML = '<p>Versie ${n}, ' + (columns.Notatie === columns.notatie) + '</p><input aria-label="Zet">';
      }`);
    const model = await fakeOllama([
      () => ({ calls: CREATE }),
      version(1),
      () => ({ text: 'Klaar 1.' }),
      version(2),
      () => ({ text: 'Klaar 2.' }),
      version(3),
      () => ({ text: 'Klaar 3.' }),
    ]);

    try {
      await useModel(page, model.url);
      await openUnhostedDrive(page);
      const main = page.locator('main');
      const frame = main.frameLocator('iframe');
      const updated = main.getByText('This app was updated');
      await sendChatMessage(page, 'Maak een schaak-app');
      for (let i = 0; i < 3; i++) await model.next();
      await expect(page.getByText('Klaar 1.')).toBeVisible();
      // By the name it was made with, too.
      await expect(frame.getByText('Versie 1, true')).toBeVisible();

      await sendChatMessage(page, 'Doe versie 2');
      await model.next();
      await expect(frame.getByText('Versie 2')).toBeVisible({
        timeout: 20_000,
      });
      await expect(updated).toHaveCount(0);
      await model.next();
      await expect(page.getByText('Klaar 2.')).toBeVisible();

      await frame.getByLabel('Zet').fill('e4');
      await sendChatMessage(page, 'Doe versie 3');
      for (let i = 0; i < 2; i++) await model.next();
      await expect(page.getByText('Klaar 3.')).toBeVisible();
      await expect(updated).toBeVisible();
      await expect(frame.getByLabel('Zet')).toHaveValue('e4');
      await main.getByRole('button', { name: 'Refresh' }).click();
      await expect(frame.getByText('Versie 3')).toBeVisible();
    } finally {
      model.close();
    }
  });

  test('looks finished without a style, and as it was made with one', async ({
    page,
  }) => {
    const version = (text: string, style: string) =>
      update(`export async function view({ root }) {
        root.innerHTML = '${style}<p>${text}</p><input aria-label="Veld"><button>Zet</button>';
      }`);
    const model = await fakeOllama([
      () => ({ calls: CREATE }),
      version('Kaal', ''),
      () => ({ text: 'Klaar 1.' }),
      version('Eigen', '<style>p { color: red; }</style>'),
      () => ({ text: 'Klaar 2.' }),
    ]);

    try {
      await useModel(page, model.url);
      await openUnhostedDrive(page);
      const frame = page.locator('main').frameLocator('iframe');
      const button = frame.getByRole('button', { name: 'Zet' });
      /** The look of the button now, and what it is without the default look. */
      const looks = () =>
        button.evaluate(el => {
          const look = () => {
            const { padding, borderWidth, backgroundColor } =
              getComputedStyle(el);

            return { padding, borderWidth, backgroundColor };
          };

          const theme = document.getElementById('__atomic_theme')!;
          const css = theme.textContent!;
          const now = look();
          theme.textContent = css.slice(
            0,
            css.indexOf(':where(#root.atomic-ui'),
          );
          const plain = look();
          theme.textContent = css;

          return { now, plain };
        });
      await sendChatMessage(page, 'Maak een schaak-app');
      for (let i = 0; i < 3; i++) await model.next();
      await expect(page.getByText('Klaar 1.')).toBeVisible();
      await expect(frame.getByText('Kaal')).toBeVisible();
      const bare = await looks();
      await expect(frame.getByLabel('Veld')).toHaveCSS(
        'padding',
        '6.4px 9.6px',
      );
      expect(bare.now.padding).toBe('6.4px 14.4px');
      expect(bare.now).not.toEqual(bare.plain);

      await sendChatMessage(page, 'Maak het rood');
      for (let i = 0; i < 2; i++) await model.next();
      await expect(page.getByText('Klaar 2.')).toBeVisible();
      await expect(frame.getByText('Eigen')).toBeVisible();
      const own = await looks();
      expect(own.now).toEqual(own.plain);
    } finally {
      model.close();
    }
  });

  test('keeps the chat next to it when that had the whole page, and says when building stopped', async ({
    page,
  }) => {
    const model = await fakeOllama([
      () => ({ calls: CREATE }),
      () => ({ text: 'Verder gegaan.' }),
      () => ({ text: 'Verder gegaan.' }),
    ]);

    try {
      await useModel(page, model.url);
      await openUnhostedDrive(page);
      const chat = await page.evaluate(
        async ({ isA, name }) => {
          const store = window.store;
          const made = await store.newResource({
            parent: store.getDrive(),
            isA,
            propVals: { [name]: 'Bouwen' },
          });
          await made.save();

          return made.subject;
        },
        { isA: ai.classes.aiChat, name: core.properties.name },
      );
      await openSubject(page, chat);
      const main = page.locator('main');
      await main.locator('[contenteditable="true"]').last().click();
      await page.keyboard.type('Maak een schaak-app');
      await main.getByTitle('Send').click();
      await model.next();

      await expect(building(page)).toBeVisible({ timeout: 20_000 });
      const sidebar = page.getByTestId('ai-sidebar');
      await expect(sidebar.getByText('Maak een schaak-app')).toBeVisible();

      // The same reply goes on there, and can be stopped there.
      await sidebar.getByTitle('Stop generating').click();
      await expect(
        page.locator('main').getByText('seems to have stopped'),
      ).toBeVisible();
      await expect(badge(page)).toHaveCount(0);
      // No code yet, so nothing to open.
      await expect(
        page.getByRole('button', { name: 'Open it anyway' }),
      ).toHaveCount(0);

      await page
        .getByRole('button', { name: 'Ask the assistant to finish it' })
        .click();
      await expect(building(page)).toBeVisible();
      // The stopped reply may have asked the model something already.
      const asked = () => model.requests.at(-1)!.messages.at(-1)!.content;
      await expect.poll(asked).toContain('"Schaak" is not finished');
      while (model.waiting() > 0) await model.next();
      await expect(sidebar.getByText('Verder gegaan.')).toBeVisible();
    } finally {
      model.close();
    }
  });

  test('does not pull the person back when they go elsewhere', async ({
    page,
  }) => {
    const model = await fakeOllama([
      () => ({ calls: CREATE }),
      update(WORKING),
      () => ({ text: 'Klaar.' }),
    ]);

    try {
      await useModel(page, model.url);
      await openUnhostedDrive(page);
      await sendChatMessage(page, 'Maak een schaak-app');
      await model.next();
      await expect(building(page)).toBeVisible({ timeout: 20_000 });

      await page.getByTestId('current-drive-title').click();
      await expect(building(page)).toHaveCount(0);
      const elsewhere = page.url();
      await model.next();
      await model.next();
      await expect(page.getByText('Klaar.')).toBeVisible({ timeout: 30_000 });
      expect(page.url()).toBe(elsewhere);
    } finally {
      model.close();
    }
  });
});
