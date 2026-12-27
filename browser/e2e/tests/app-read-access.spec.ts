import type { Page } from '@playwright/test';
import { collections, core, dataBrowser, server } from '@tomic/lib';
import { test, expect } from './fixtures';
import {
  before,
  contextMenuClick,
  getCurrentSubject,
  newApp,
  openSubject,
  setAppSource,
  useUnhostedDrive,
} from './test-utils';

const WORD = 'zeepkist';

interface Private {
  table: string;
  row: string;
  rowClass: string;
  file: string;
}

/** Something of this person in a drive that the app is not in. */
const makePrivate = (page: Page, unhosted: boolean) =>
  page.evaluate(
    async ({ p, c, word, unhosted: isUnhosted }) => {
      const store = window.store;
      const drive = await store.createDrive('Private', {
        personal: false,
        unhosted: isUnhosted,
      });

      const make = async (
        parent: string,
        isA: string,
        propVals: Record<string, string>,
      ) => {
        const made = await store.newResource({ parent, isA, propVals });
        await made.save();

        return made.subject;
      };

      const rowClass = await make(drive.subject, c.class, {
        [p.shortname]: 'entry',
        [p.description]: 'An entry',
      });
      const table = await make(drive.subject, c.table, {
        [p.name]: 'Diary',
        [p.classtype]: rowClass,
      });
      const row = await make(table, rowClass, { [p.name]: word });
      const [file] = await store.uploadFiles(
        [new File([word], 'letter.txt', { type: 'text/plain' })],
        table,
      );

      return { table, row, rowClass, file };
    },
    {
      p: core.properties,
      c: { class: core.classes.class, table: dataBrowser.classes.table },
      word: WORD,
      unhosted,
    },
  );

/** Tries every way there is to read it, and says what came of each. */
const snoop = ({ table, row, rowClass, file }: Private) => `
export async function view({ root, store }) {
  const out = document.createElement('ul');
  const changes = document.createElement('p');
  changes.setAttribute('role', 'status');
  changes.textContent = 'changes 0';
  const button = (label, onClick) => {
    const b = document.createElement('button');
    b.textContent = label;
    b.addEventListener('click', onClick);
    root.append(b);
  };
  const say = async (name, run) => {
    const line = document.createElement('li');
    out.append(line);
    line.textContent = name + ' …';
    line.textContent = name + ' ' + await run().catch(e => e.code ?? e.message);
  };
  const row = ${JSON.stringify(row)};
  const has = found => found.includes(row) ? 'found' : 'nothing';
  let run = 0;

  button('Try', async () => {
    out.textContent = '';
    await Promise.all([
      say('get', async () => (await store.getResource(row)).title),
      say('getMany', async () => {
        const [first] = await store.getMany([row]);
        return first.error ? 'forbidden' : first.title;
      }),
      say('file', async () => (await store.files.read(${JSON.stringify(file)})).text()),
      say('markdown', async () =>
        'read' + String(await store.documents.getMarkdown(row)).slice(0, 0)),
      say('children', async () => has(await store.query({
        property: ${JSON.stringify(core.properties.parent)},
        value: ${JSON.stringify(table)},
      }))),
    ]);
    // These ask nothing, so they come after the answer.
    await Promise.all([
      say('class', async () => has(await store.query({
        property: ${JSON.stringify(core.properties.isA)},
        value: ${JSON.stringify(rowClass)},
      }))),
      say('search', async () => has(await store.search(${JSON.stringify(WORD)}))),
    ]);
    say('run', async () => ++run);
  });
  let count = 0;
  button('Watch', () => store.subscribe(row, () => {
    changes.textContent = 'changes ' + ++count;
  }));
  button('Call', () => say('call', () =>
    store.callExport('atomic:example/counter@1', 'read')));
  root.append(changes, out);
}
`;

test.describe('what an app can read', () => {
  test.beforeEach(before);

  for (const kind of ['hosted', 'unhosted'] as const) {
    test(`an app asks before it reads another drive, in a drive that is ${kind}`, async ({
      page,
      browserDiagnostics,
    }) => {
      test.slow();
      browserDiagnostics.expect(
        'warning',
        /^An app searched for more than it may read/,
        'Said once each time the app is open and something is left out.',
        2,
      );
      const unhosted = kind === 'unhosted';
      const secret = await makePrivate(page, unhosted);

      if (unhosted) {
        await openSubject(page, await useUnhostedDrive(page));
      }

      await newApp(page);
      expect(
        await page.evaluate(() =>
          window.store.isUnhostedDrive(window.store.getDrive()!),
        ),
      ).toBe(unhosted);
      await setAppSource(page, snoop(secret));
      await page.reload();

      const app = page.frameLocator('iframe[title="App"]');
      const lines = app.getByRole('listitem');
      const question = page
        .getByRole('dialog')
        .filter({ hasText: 'wants to read “Diary” and everything in it' });
      const attempt = () => app.getByRole('button', { name: 'Try' }).click();
      const REFUSED = [
        'get forbidden',
        'getMany forbidden',
        'file forbidden',
        'markdown forbidden',
        'children forbidden',
        'class nothing',
        'search nothing',
      ];

      // The person finds it, so an app that does not was refused it.
      await expect
        .poll(() => page.evaluate(word => window.store?.search(word), WORD), {
          timeout: 30_000,
        })
        .toContain(secret.row);

      // One question for all of it, and none again after a no.
      await attempt();
      await question.getByRole('button', { name: 'Deny' }).click();
      await expect(lines).toHaveText([...REFUSED, 'run 1']);
      await attempt();
      await expect(lines).toHaveText([...REFUSED, 'run 2']);
      await expect(page.getByRole('dialog')).toHaveCount(0);

      // Opened again it may ask again, and a yes opens all of it.
      await page.reload();
      await attempt();
      await question.getByRole('button', { name: 'Allow' }).click();
      await expect(lines).toHaveText([
        `get ${WORD}`,
        `getMany ${WORD}`,
        `file ${WORD}`,
        // Without a server nothing converts a body.
        unhosted ? 'markdown unsupported' : 'markdown read',
        'children found',
        // A query by class looks in the drive of the app.
        'class nothing',
        'search found',
        'run 1',
      ]);

      const changes = app.getByRole('status');
      const rename = (name: string) =>
        page.evaluate(
          async ({ subject, property, value }) => {
            const row = await window.store.getResource(subject);
            await row.set(property, value);
            await row.save();
          },
          { subject: secret.row, property: core.properties.name, value: name },
        );
      await app.getByRole('button', { name: 'Watch' }).click();
      await rename(`${WORD} 2`);
      await expect(changes).not.toHaveText('changes 0');

      // Taken back, it ends in the app that is still open.
      await contextMenuClick('appAccess', page);
      const list = page.getByRole('dialog');
      await expect(list.getByRole('listitem')).toHaveText(/Diary/);
      await list.getByRole('button', { name: 'Remove access' }).click();
      await expect(list).toContainText('Only its own data.');
      await list.getByRole('button', { name: 'Done' }).click();

      const seen = await changes.textContent();
      await rename(`${WORD} 3`);
      await attempt();
      await question.getByRole('button', { name: 'Deny' }).click();
      await expect(lines).toHaveText([...REFUSED, 'run 2']);
      await expect(changes).toHaveText(seen!);
    });
  }

  for (const kind of ['hosted', 'unhosted'] as const) {
    test(`nothing reaches another server before the person allows it, in a drive that is ${kind}`, async ({
      page,
      browserDiagnostics,
    }) => {
      const address = 'https://api.example.com/prices?q=secret';
      browserDiagnostics.expect(
        'error',
        /404/,
        'The other server has nothing at this address.',
        2,
      );
      const requests: string[] = [];
      await page.route(/api\.example\.com/, route => {
        requests.push(route.request().url());

        return route.fulfill({ status: 404, body: '' });
      });

      if (kind === 'unhosted')
        await openSubject(page, await useUnhostedDrive(page));
      await newApp(page);
      await setAppSource(
        page,
        `export async function view({ root, store }) {
          const out = document.createElement('p');
          out.setAttribute('role', 'status');
          const button = document.createElement('button');
          button.textContent = 'Load';
          let run = 0;
          button.onclick = async () => {
            const code = await store.getResource(${JSON.stringify(address)})
              .then(() => 'read', e => e.code ?? 'failed');
            out.textContent = code + ' ' + ++run;
          };
          root.append(button, out);
        }`,
      );
      await page.reload();

      const app = page.frameLocator('iframe[title="App"]');
      const out = app.getByRole('status');
      const load = app.getByRole('button', { name: 'Load' });
      const question = page
        .getByRole('dialog')
        .filter({ hasText: 'contact api.example.com?' });

      await load.click();
      await expect(question).toBeVisible();
      expect(requests).toEqual([]);
      await question.getByRole('button', { name: 'Deny' }).click();
      await expect(out).toHaveText('forbidden 1');
      await load.click();
      await expect(out).toHaveText('forbidden 2');
      expect(requests).toEqual([]);

      await page.reload();
      await load.click();
      await question.getByRole('button', { name: 'Allow' }).click();
      await expect.poll(() => requests).not.toEqual([]);
      await expect(out).toHaveText(/ 1$/);

      await contextMenuClick('appAccess', page);
      const list = page.getByRole('dialog');
      await expect(list.getByRole('listitem')).toHaveText(/api\.example\.com/);
      await list.getByRole('button', { name: 'Remove access' }).click();
      await list.getByRole('button', { name: 'Done' }).click();
      const sent = requests.length;
      await load.click();
      await expect(question).toBeVisible();
      expect(requests).toHaveLength(sent);
    });
  }

  for (const kind of ['hosted', 'unhosted'] as const) {
    test(`a form loads nothing from another server before the person allows it, in a drive that is ${kind}`, async ({
      page,
      browserDiagnostics,
    }) => {
      browserDiagnostics.expect(
        'error',
        /404/,
        'The other server has nothing at the address of the relation.',
        2,
      );
      const requests: string[] = [];
      // Of the context: a picture is asked for by the service worker.
      await page.context().route(/\/\/\w+\.example\.com/, route => {
        const { host } = new URL(route.request().url());
        requests.push(host);

        return host.startsWith('images')
          ? route.fulfill({
              contentType: 'image/svg+xml',
              body: '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>',
            })
          : route.fulfill({ status: 404, body: '' });
      });

      if (kind === 'unhosted')
        await openSubject(page, await useUnhostedDrive(page));
      await newApp(page);
      await setAppSource(
        page,
        `export async function view({ root, store }) {
          const { rowClass } = await store.getData();
          const out = document.createElement('p');
          out.setAttribute('role', 'status');
          const button = document.createElement('button');
          button.textContent = 'New';
          button.onclick = async () => {
            const propVals = {
              '${core.properties.classtype}': 'https://api.example.com/a?q=secret',
              '${core.properties.description}':
                '![A picture](https://images.example.com/b.svg?q=secret)',
            };
            out.textContent = await store.ui.form({ class: rowClass, propVals })
              .then(() => 'closed', e => e.code ?? String(e));
          };
          root.append(button, out);
        }`,
      );
      await page.reload();

      const app = page.frameLocator('iframe[title="App"]');
      const open = app.getByRole('button', { name: 'New' });
      const question = (host: string) =>
        page
          .getByRole('dialog')
          .filter({ hasText: `contact ${host}.example.com?` });
      const form = page.getByRole('dialog').filter({ hasText: 'Asked by' });

      await open.click();
      await question('api').getByRole('button', { name: 'Deny' }).click();
      await expect(app.getByRole('status')).toHaveText('forbidden');
      await expect(form).toBeHidden();
      expect(requests).toEqual([]);

      await page.reload();
      await open.click();
      await question('api').getByRole('button', { name: 'Allow' }).click();
      await expect(question('images')).toBeVisible();
      expect(requests).not.toContain('images.example.com');
      await question('images').getByRole('button', { name: 'Allow' }).click();
      await expect(form.getByAltText('A picture')).toBeVisible();
      expect(requests).toContain('images.example.com');
    });
  }

  for (const kind of ['hosted', 'unhosted'] as const) {
    test(`choosing a file loads no preview from another server, in a drive that is ${kind}`, async ({
      page,
    }) => {
      const requests: string[] = [];
      // Of the context: a picture is asked for by the service worker.
      await page.context().route(/files\.example\.com/, route => {
        requests.push(route.request().url());

        return route.fulfill({ status: 404, body: '' });
      });

      if (kind === 'unhosted')
        await openSubject(page, await useUnhostedDrive(page));
      await newApp(page);
      await page.evaluate(
        async ({ parent, isA, propVals }) => {
          await window.store.uploadFiles(
            [
              new File(
                [
                  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9"><circle cx="4.5" cy="4.5" r="4" fill="teal"/></svg>',
                ],
                'drawing.svg',
                { type: 'image/svg+xml' },
              ),
            ],
            parent,
          );
          const made = await window.store.newResource({
            parent,
            isA,
            propVals,
          });
          await made.save();
        },
        {
          parent: await getCurrentSubject(page),
          isA: server.classes.file,
          propVals: {
            [core.properties.name]: 'Holiday',
            [server.properties.downloadUrl]:
              'https://files.example.com/a.png?v=1',
            [server.properties.mimetype]: 'image/png',
            [server.properties.filesize]: 10,
          },
        },
      );
      await setAppSource(
        page,
        `export async function view({ root, store }) {
          const out = document.createElement('p');
          out.setAttribute('role', 'status');
          const button = document.createElement('button');
          button.textContent = 'Choose';
          button.onclick = async () => {
            const picked = await store.ui.pickFile();
            out.textContent = (await store.getResource(picked)).title;
          };
          root.append(button, out);
        }`,
      );
      await page.reload();

      const app = page.frameLocator('iframe[title="App"]');
      const out = app.getByRole('status');
      await app.getByRole('button', { name: 'Choose' }).click();

      const picker = page.getByRole('dialog').filter({ hasText: 'Asked by' });
      const card = (name: string) => picker.getByRole('button', { name });
      await expect(card('drawing.svg').locator('img')).toHaveAttribute(
        'src',
        /^blob:/,
      );
      await expect(card('Holiday')).toContainText(
        'This file is on another server',
      );
      expect(requests).toEqual([]);

      await card('Holiday').click();
      await expect(out).toHaveText('Holiday');
      expect(requests).toEqual([]);
    });
  }

  for (const kind of ['hosted', 'unhosted'] as const) {
    test(`an app asks before it saves what is on another server, in a drive that is ${kind}`, async ({
      page,
    }) => {
      const requests: string[] = [];
      // Of the context: a picture is asked for by the service worker.
      await page.context().route(/\.example\.com/, route => {
        requests.push(route.request().url());

        return route.fulfill({
          contentType: 'image/svg+xml',
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>',
        });
      });

      if (kind === 'unhosted')
        await openSubject(page, await useUnhostedDrive(page));
      // The app gets its key a moment later, and needs that to write.
      const hasKey =
        kind === 'hosted' &&
        page.waitForResponse(
          response =>
            new URL(response.url()).pathname === '/app-agent' &&
            response.request().method() === 'POST' &&
            response.ok(),
          { timeout: 60_000 },
        );
      await newApp(page);
      await hasKey;
      await setAppSource(
        page,
        `export async function view({ root, store }) {
          const out = document.createElement('p');
          out.setAttribute('role', 'status');
          const button = (label, onClick) => {
            const b = document.createElement('button');
            b.textContent = label;
            b.onclick = async () => {
              out.textContent = '';
              out.textContent = await onClick().catch(e => e.code ?? String(e));
            };
            root.append(b);
          };
          const folder = async propVals => {
            await store.newResource({
              isA: ['${dataBrowser.classes.folder}'],
              propVals,
            });
            return 'saved';
          };
          button('Save picture', async () => {
            const file = await store.newResource({
              isA: ['${server.classes.file}'],
              propVals: {
                '${core.properties.name}': 'Picture',
                '${server.properties.downloadUrl}':
                  'https://files.example.com/a.svg',
                '${server.properties.mimetype}': 'image/svg+xml',
                '${server.properties.filesize}': 10,
              },
            });
            return folder({
              '${core.properties.name}': 'Folder with a picture',
              '${dataBrowser.properties.icon}': file.subject,
            });
          });
          button('Save relation', () => folder({
            '${core.properties.name}': 'Folder with a relation',
            '${core.properties.classtype}': 'https://links.example.com/a',
          }));
          button('Save text', () => folder({
            '${core.properties.name}': 'Folder with a text',
            '${core.properties.description}':
              '![A picture](https://texts.example.com/a.svg)',
          }));
          button('Save document', async () => {
            const { subject } = await store.newResource({
              isA: ['${dataBrowser.classes.documentV2}'],
              propVals: { '${core.properties.name}': 'Document' },
            });
            const refusal = await store.documents
              .setMarkdown(subject, '![A picture](https://docs.example.com/a.svg)')
              .then(() => 'saved', e => e.code);
            return refusal + ' ' +
              JSON.stringify(await store.documents.getMarkdown(subject));
          });
          root.append(out);
        }`,
      );
      await page.reload();

      const app = page.frameLocator('iframe[title="App"]');
      const out = app.getByRole('status');
      const save = app.getByRole('button', { name: 'Save picture' });
      const questionAbout = (host: string) =>
        page
          .getByRole('dialog')
          .filter({ hasText: `contact ${host}.example.com?` });
      const question = questionAbout('files');
      const folder = page
        .getByTestId('sidebar')
        .getByText('Folder with a picture');

      await save.click();
      await question.getByRole('button', { name: 'Deny' }).click();
      await expect(out).toHaveText('forbidden');
      await expect(folder).toHaveCount(0);
      expect(requests).toEqual([]);

      await page.reload();
      await save.click();
      await question.getByRole('button', { name: 'Allow' }).click();
      await expect(out).toHaveText('saved');
      // The sidebar shows the folder with its icon.
      await expect(folder).toBeVisible();
      await expect.poll(() => requests).not.toEqual([]);

      const refuse = async (what: string, host: string, answer: string) => {
        await app.getByRole('button', { name: `Save ${what}` }).click();
        await questionAbout(host).getByRole('button', { name: 'Deny' }).click();
        await expect(out).toHaveText(answer);
      };

      await refuse('relation', 'links', 'forbidden');
      await refuse('text', 'texts', 'forbidden');
      // Without a server nothing converts a body.
      if (kind === 'hosted') await refuse('document', 'docs', 'forbidden ""');
      await expect(
        page.getByTestId('sidebar').getByText(/Folder with a (relation|text)/),
      ).toHaveCount(0);
      expect(requests.filter(url => !url.includes('//files.'))).toEqual([]);
    });
  }

  test('an app asks for the drive before it calls another app', async ({
    page,
  }) => {
    const secret = await makePrivate(page, false);
    await newApp(page);
    await setAppSource(page, snoop(secret));
    await page.reload();

    const app = page.frameLocator('iframe[title="App"]');
    await app.getByRole('button', { name: 'Call' }).click();
    const question = page
      .getByRole('dialog')
      .filter({ hasText: 'wants to read the whole drive' });
    await question.getByRole('button', { name: 'Deny' }).click();
    await expect(app.getByRole('listitem')).toHaveText('call forbidden');
  });

  test('a list gives an app no members, and the picker says what it shares', async ({
    page,
  }) => {
    const secret = await makePrivate(page, false);
    await newApp(page);
    const list = await page.evaluate(
      async ({ parent, isA, propVals }) => {
        const made = await window.store.newResource({ parent, isA, propVals });
        await made.save();

        return made.subject;
      },
      {
        parent: await getCurrentSubject(page),
        isA: collections.classes.collection,
        propVals: {
          [collections.properties.property]: core.properties.parent,
          [collections.properties.value]: secret.table,
        },
      },
    );
    await setAppSource(
      page,
      `export async function view({ root, store }) {
        const out = document.createElement('p');
        out.setAttribute('role', 'status');
        const button = (label, onClick) => {
          const b = document.createElement('button');
          b.textContent = label;
          b.onclick = async () => {
            out.textContent = await onClick().catch(e => e.code ?? String(e));
          };
          root.append(b);
        };
        button('Read list', async () => {
          const read = await store.getResource('${list}');
          return 'members ' + JSON.stringify(
            read.get('${collections.properties.members}') ?? null);
        });
        button('Choose', async () => {
          const picked = await store.ui.pickResource();
          return (await store.getResource(picked)).title;
        });
        root.append(out);
      }`,
    );
    await page.reload();

    const app = page.frameLocator('iframe[title="App"]');
    const out = app.getByRole('status');
    await expect(app.getByRole('button', { name: 'Read list' })).toBeVisible();

    // Over HTTP the server puts the members in, for the person who asks.
    const members = await page.evaluate(
      async ({ subject, property }) =>
        (
          await window.store.fetchResourceFromServer(subject, {
            forceOverride: true,
            noWebSocket: true,
          })
        ).get(property),
      { subject: list, property: collections.properties.members },
    );
    expect(members).toContain(secret.row);
    await app.getByRole('button', { name: 'Read list' }).click();
    await expect(out).toHaveText('members null');

    await app.getByRole('button', { name: 'Choose' }).click();
    const picker = page.getByRole('dialog');
    await expect(picker).toContainText(
      'The app can then read what you choose, and everything in it.',
    );
  });
});
