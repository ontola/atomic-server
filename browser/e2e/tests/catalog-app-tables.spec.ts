import { createHash } from 'node:crypto';
import { test, expect } from './fixtures';
import {
  before,
  FRONTEND_URL,
  openSubject,
  useUnhostedDrive,
  waitForSynced,
} from './test-utils';
import {
  catalogAppProperties,
  core,
  dataBrowser,
  Datatype,
  taskSchema,
} from '@tomic/lib';
import type { Page } from '@playwright/test';

const P = 'https://atomicdata.dev/integrations/properties/';
const { name, description, shortname, isA, parent, recommends, datatype } =
  core.properties;

const DUE = taskSchema.properties.dueDate;

const classOf = (short: string, label: string, columns: string[]) => ({
  [isA]: [core.classes.class],
  [shortname]: short,
  [name]: label,
  [description]: `A ${short} of Planner.`,
  [recommends]: [name, ...columns],
});

const linkTo = (short: string, label: string) => ({
  [isA]: [core.classes.property],
  [shortname]: short,
  [name]: label,
  [description]: `The ${short} it is in.`,
  [datatype]: Datatype.ATOMIC_URL,
});

/** What a version of the app names in its manifest and its code. */
interface Types {
  task: string;
  list: string;
  workspace: string;
  inList: string;
  inWorkspace: string;
  /** What a task requires. */
  values?: Record<string, string>;
  /** Columns that the table of tasks shows. */
  columns: string[];
}

/** Types on a site that is not Atomic, which only the browser can read. */
async function publishOnSite(page: Page): Promise<Types> {
  const home = 'https://planner.example/v1/';
  const types: Types = {
    task: `${home}class/task`,
    list: `${home}class/list`,
    workspace: `${home}class/workspace`,
    inList: `${home}property/list`,
    inWorkspace: `${home}property/workspace`,
    columns: ['List', 'Due'],
  };
  const definitions: Record<string, object> = {
    // A due date is a term that Atomic has.
    [types.task]: classOf('task', 'Task', [types.inList, DUE]),
    [types.list]: classOf('list', 'List', [types.inWorkspace]),
    [types.workspace]: classOf('workspace', 'Workspace', []),
    [types.inList]: linkTo('list', 'List'),
    [types.inWorkspace]: linkTo('workspace', 'Workspace'),
  };
  await page.route(`${home}**`, route => {
    const subject = route.request().url();

    return route.fulfill({
      headers: { 'access-control-allow-origin': '*' },
      contentType: 'application/ad+json',
      body: JSON.stringify({ '@id': subject, ...definitions[subject] }),
    });
  });

  return types;
}

/**
 * Stand-ins that every server has. It reads the class of a row to check it,
 * and a test server cannot read what only the browser sees, or a site that a
 * test on another machine serves.
 */
const EMBEDDED: Types = {
  task: 'https://atomicdata.dev/classes/PlainText',
  list: 'https://atomicdata.dev/class/DisplayStyle',
  workspace: 'https://atomicdata.dev/classes/Peer',
  inList: taskSchema.properties.statusProperty,
  inWorkspace: taskSchema.properties.statusProperty,
  values: { [description]: 'Before the rain' },
  columns: ['description'],
};

/**
 * Tasks in lists in workspaces, each in a table of its own, as Focus has them.
 * On a host that ignores its manifest it has one table, for tasks.
 */
const sourceOf = ({ inList, inWorkspace, values = {} }: Types) => `
const NAME = '${name}';

export async function view({ root, store }) {
  const { table, rowClass, tables } = await store.getData();
  const tasks = { table, rowClass };
  const { lists, workspaces } = tables;

  root.innerHTML = \`
    <div class="atomic-ui">
      <h1>Planner</h1>
      <input aria-label="Workspace"> <input aria-label="List">
      <input aria-label="Task"> <input aria-label="Due" type="date">
      <button>Add task</button>
      <div class="all"></div>
    </div>\`;
  const field = label => root.querySelector('[aria-label=' + label + ']');
  const add = async (to, name, values = {}) => {
    const row = (await store.getRows(to)).find(each => each.get(NAME) === name);
    return row ?? store.newResource({
      parent: to.table, isA: [to.rowClass], propVals: { [NAME]: name, ...values },
    });
  };

  async function refresh() {
    const items = document.createElement('ul');

    for (const task of await store.getRows(tasks)) {
      const item = document.createElement('li');
      const list = task.get('${inList}');
      item.textContent = task.get(NAME) +
        (list ? ' in ' + (await store.getResource(list)).get(NAME) : '');
      items.append(item);
    }

    root.querySelector('.all').replaceChildren(items);
  }

  root.querySelector('button').onclick = async () => {
    const values = ${JSON.stringify(values)};

    if (lists) {
      const workspace = await add(workspaces, field('Workspace').value);
      const list = await add(lists, field('List').value, {
        '${inWorkspace}': workspace.subject,
      });
      values['${inList}'] = list.subject;
      if (field('Due').value) values['${DUE}'] = field('Due').value;
    }

    await add(tasks, field('Task').value, values);
    await refresh();
  };

  await refresh();
}
`;

const manifestOf = ({ task, list, workspace }: Types) => ({
  schemaVersion: 1,
  tables: {
    tasks: { name: 'Tasks', rowClass: task },
    lists: { name: 'Lists', rowClass: list },
    workspaces: { name: 'Workspaces', rowClass: workspace },
  },
});

const integrityOf = (content: string) =>
  `sha384-${createHash('sha384').update(content).digest('base64')}`;

/** Serves a catalog with one version of the app, and opens it. */
async function publish(
  page: Page,
  version: string,
  types: Types,
  manifest?: object,
) {
  const source = `${sourceOf(types)}// ${version}`;
  const module = `planner/${version}/ui.js`;
  const manifestFile = `planner/${version}/app.json`;
  const manifestText = JSON.stringify(manifest);
  await page.route('**/integrations/catalog.json', route =>
    route.fulfill({
      json: [
        {
          [isA]: [
            'https://atomicdata.dev/integrations/classes/PluginCatalogEntry',
          ],
          [catalogAppProperties.shortname]: 'planner',
          [catalogAppProperties.name]: 'Planner',
          [catalogAppProperties.emoji]: '🗂️',
          [catalogAppProperties.description]: 'Tasks, in lists.',
          [`${P}enabled`]: true,
          [`${P}experimental`]: false,
          [catalogAppProperties.version]: version,
          [catalogAppProperties.module]: module,
          [catalogAppProperties.integrity]: integrityOf(source),
          ...(manifest
            ? {
                [catalogAppProperties.manifest]: manifestFile,
                [catalogAppProperties.manifestIntegrity]:
                  integrityOf(manifestText),
              }
            : {}),
        },
      ],
    }),
  );
  await page.route(`**/${module}`, route =>
    route.fulfill({ body: source, contentType: 'text/javascript' }),
  );
  await page.route(`**/${manifestFile}`, route =>
    route.fulfill({ body: manifestText, contentType: 'application/json' }),
  );
  await page.goto(`${FRONTEND_URL}/app/apps`);

  return page.locator('[data-catalog-app="planner"]');
}

async function addTask(page: Page, task: string, shown: string) {
  const app = page.frameLocator('iframe[title="App"]');
  await expect(app.getByRole('heading', { name: 'Planner' })).toBeVisible({
    timeout: 30_000,
  });
  await app.getByLabel('Workspace').fill('Home');
  await app.getByLabel('List').fill('Garden');
  await app.getByLabel('Task', { exact: true }).fill(task);
  await app.getByLabel('Due').fill('2027-03-01');
  await app.getByRole('button', { name: 'Add task' }).click();
  await expect(app.getByRole('listitem').filter({ hasText: task })).toHaveText(
    shown,
    { timeout: 20_000 },
  );
}

const appSubject = async (page: Page) =>
  (await page.locator('main[about]').getAttribute('about'))!;

/** The tables under the app, by name: the class of their rows. */
const tablesOf = (page: Page, app: string) =>
  page.evaluate(
    async ([subject, tableClass, p]) => {
      const store = window.store;
      const drive = JSON.parse(localStorage.getItem('drive')!);
      const found: Record<string, { table: string; rowClass: string }> = {};

      for (const child of await store.localDriveSubjects(
        drive,
        p.parent,
        subject,
      )) {
        const resource = await store.getResource(child);
        if ((resource.get(p.isA) as string[]).includes(tableClass))
          found[resource.get(p.name) as string] = {
            table: child,
            rowClass: resource.get(p.classtype) as string,
          };
      }

      return found;
    },
    [
      app,
      dataBrowser.classes.table,
      { parent, isA, name, classtype: core.properties.classtype },
    ] as const,
  );

test.describe('catalog apps with several tables', () => {
  test.beforeEach(before);

  const setUp = async (page: Page, kind: 'hosted' | 'unhosted') => {
    if (kind === 'hosted') return EMBEDDED;
    await useUnhostedDrive(page);

    return publishOnSite(page);
  };

  for (const kind of ['hosted', 'unhosted'] as const) {
    test(`an app has its tables, of published types (${kind} drive)`, async ({
      page,
    }) => {
      const types = await setUp(page, kind);

      const card = await publish(page, '0.1.0', types, manifestOf(types));
      await card.getByRole('button', { name: 'Install Planner' }).click();
      await addTask(page, 'Plant beans', 'Plant beans in Garden');
      if (kind === 'hosted') await waitForSynced(page);

      const tables = await tablesOf(page, await appSubject(page));
      expect(
        Object.entries(tables)
          .map(([called, { rowClass }]) => [called, rowClass])
          .sort(),
      ).toEqual([
        ['Lists', types.list],
        ['Tasks', types.task],
        ['Workspaces', types.workspace],
      ]);

      await openSubject(page, tables.Tasks.table);
      const main = page.getByRole('main');
      for (const column of types.columns)
        await expect(
          main.getByRole('columnheader').filter({ hasText: column }),
        ).toBeVisible();
      await expect(
        main.getByRole('gridcell', { name: 'Plant beans' }),
      ).toBeVisible();
      if (kind === 'unhosted')
        await expect(
          main.getByRole('gridcell', { name: 'Garden' }),
        ).toBeVisible();
    });

    test(`an update adds tables and columns, and keeps the rows (${kind} drive)`, async ({
      page,
    }) => {
      const types = await setUp(page, kind);

      const first = await publish(page, '0.1.0', types);
      await first.getByRole('button', { name: 'Install Planner' }).click();
      await addTask(page, 'Old task', 'Old task');
      const app = await appSubject(page);
      if (kind === 'hosted') await waitForSynced(page);

      const card = await publish(page, '0.2.0', types, manifestOf(types));
      await card.getByRole('button', { name: 'Update to 0.2.0' }).click();
      await expect(card.getByText('Installed 0.2.0')).toBeVisible();

      await openSubject(page, app);
      await addTask(page, 'New task', 'New task in Garden');
      if (kind === 'hosted') await waitForSynced(page);

      const { Items: tasks, ...more } = await tablesOf(page, app);
      expect(Object.keys(more).sort()).toEqual(['Lists', 'Workspaces']);
      await openSubject(page, tasks.table);
      const main = page.getByRole('main');
      await expect(
        main
          .getByRole('columnheader')
          .filter({ hasText: types.columns.at(-1)! }),
      ).toBeVisible();
      for (const task of ['Old task', 'New task'])
        await expect(main.getByRole('gridcell', { name: task })).toBeVisible();
    });
  }

  test('an app is not installed before its types are published', async ({
    page,
    browserDiagnostics,
  }) => {
    const types = await publishOnSite(page);
    await page.route(types.list, route => route.fulfill({ status: 404 }));
    for (const message of [/status of 404/, /404 Not found/])
      browserDiagnostics.expect(
        'error',
        message,
        'The type is not published yet.',
        1,
        undefined,
        { optional: true },
      );
    const card = await publish(page, '0.1.0', types, manifestOf(types));
    await card.getByRole('button', { name: 'Install Planner' }).click();
    await expect(
      page.getByText(/its table "Lists" is not available/).first(),
    ).toBeVisible({ timeout: 20_000 });
    await expect(
      card.getByRole('button', { name: 'Install Planner' }),
    ).toBeVisible();
  });
});
