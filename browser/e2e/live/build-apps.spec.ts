// A real model builds apps with the assistant. Not a test of the app: it shows
// how far a model gets, so that a change can be compared. See README.md.
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { chromium, type Page } from '@playwright/test';
import { test as base, expect } from '../tests/fixtures';
import { before, currentDriveTitle, openSubject } from '../tests/test-utils';
import { sendChatMessage } from '../tests/ai-mock';
import { useModel } from '../tests/ollama-mock';
import { SETS, type Case } from './cases';
import { fakeModel } from './fake';
import { ollamaProxy } from './ollamaProxy';
import {
  writeSummary,
  type AppFound,
  type Answer,
  type CaseResult,
} from './summary';

const {
  MODEL = '',
  OUT = '/tmp/live-ai',
  OLLAMA = 'http://127.0.0.1:11434',
  THINK,
  COMMIT,
  STOP_FILE,
  KEEP,
} = process.env;
const MINUTES = Number(process.env.MINUTES || 10);
const TOTAL_MINUTES = Number(process.env.TOTAL_MINUTES || Infinity);
/** Counted from the command, so building is part of it. */
const DEADLINE =
  Number(process.env.STARTED || Date.now()) + TOTAL_MINUTES * 60_000;

const whyNotStart = () =>
  STOP_FILE && existsSync(STOP_FILE)
    ? 'the stop file was there'
    : Date.now() >= DEADLINE
      ? `the ${TOTAL_MINUTES} minutes were over`
      : undefined;

const { SET } = process.env;
const CASES = SET ? SETS[Number(SET) - 1] : SETS.flat();
if (!CASES)
  throw new Error(`No such set: ${SET}. There are: 1 to ${SETS.length}`);

const wanted = process.env.CASES?.split(',').map(id => id.trim());
const chosen = CASES.filter(({ id }) => !wanted || wanted.includes(id));
const unknown = wanted?.filter(id => !CASES.some(each => each.id === id)) ?? [];
if (unknown.length)
  throw new Error(
    `No such case: ${unknown}. There are: ${CASES.map(({ id }) => id).join()}`,
  );

const LOOK_MS = 2000;
/** Looks without anything going on, before the answer counts as over. */
const QUIET = 5;
/** The same, for a message that never got to the model. */
const SILENT = 30;

/** How long a page may take to answer at all. */
const FROZEN_MS = 30_000;

class Frozen extends Error {}

/** With `KEEP`, a browser profile per case that is there afterwards. */
const test = KEEP
  ? base.extend({
      context: async ({ launchOptions, viewport, locale }, use, { title }) => {
        const context = await chromium.launchPersistentContext(
          join(OUT, title, 'profile'),
          { ...launchOptions, viewport, locale },
        );
        await use(context);
        await context.close();
      },
    })
  : base;

/** Starts the server of this run again, and a browser with a case's profile. */
function writeOpener() {
  const server = Object.entries(process.env)
    .filter(([name]) =>
      /^ATOMIC_(\w+_DIR|IP|PORT|DOMAIN|WEBSITE_ORIGIN)$/.test(name),
    )
    .map(([name, value]) => `${name}='${value}'`);
  const binary = join(
    dirname(process.env.ATOMIC_DATA_DIR!),
    'bin/atomic-server',
  );
  writeFileSync(
    join(OUT, 'open.sh'),
    `#!/bin/sh
# Opens what a case made: sh open.sh <case>
[ -d '${OUT}'/"$1"/profile ] || { echo "Name one of: ${chosen.map(each => each.id).join(' ')}"; exit 1; }
${server.join(' ')} '${binary}' > '${OUT}/open.log' 2>&1 &
trap "kill $!" EXIT INT TERM
until curl -fso /dev/null '${process.env.ATOMIC_SERVICE_URL}'; do kill -0 $! || exit 1; sleep 1; done
'${process.env.CHROME || chromium.executablePath()}' --user-data-dir='${OUT}'/"$1"/profile --password-store=basic --use-mock-keychain --no-first-run '${process.env.FRONTEND_URL}'
`,
  );
}

if (KEEP) writeOpener();

/** A page that is stuck answers nothing, and most calls to it then wait for
 *  good: no time limit of ours would be looked at again. */
function inTime<T>(call: Promise<T>, ms = FROZEN_MS): Promise<T> {
  let timer: NodeJS.Timeout;

  return Promise.race([
    call,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Frozen(`No answer from the page in ${ms / 1000} s`)),
        ms,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

for (const [n, { id, messages, table }] of chosen.entries())
  test(id, async ({ page, browserDiagnostics }) => {
    test.skip(!MODEL, 'MODEL names no model to build apps with');
    test.setTimeout((MINUTES * messages.length + 5) * 60_000);
    // What a model makes may log anything. It is in the log below.
    for (const kind of ['error', 'warning', 'pageerror'] as const)
      browserDiagnostics.expect(kind, /[^]*/, 'a live run', 1e6, undefined, {
        optional: true,
      });

    const folder = join(OUT, id);
    mkdirSync(folder, { recursive: true });
    const skipped = whyNotStart();
    if (skipped) save({ id, answers: [], apps: [], skipped });
    test.skip(!!skipped, skipped);
    const start = Date.now();

    const log = (value: object) =>
      appendFileSync(
        join(folder, 'log.jsonl'),
        `${JSON.stringify({ s: Math.round((Date.now() - start) / 1000), ...value })}\n`,
      );

    const result: CaseResult = { id, answers: [], apps: [] };
    const fake =
      MODEL === 'fake'
        ? await fakeModel(table ? 'table' : n, () => freeze(page))
        : undefined;
    const proxy = await ollamaProxy(fake?.url ?? OLLAMA, {
      folder,
      think: THINK ? THINK === '1' : undefined,
      log,
    });
    let crashed = false;
    page.on('crash', () => {
      crashed = true;
      log({ crashed });
    });
    page.on('pageerror', error => log({ pageerror: error.message }));

    try {
      await useModel(page, proxy.url, fake ? 'qwen:test' : MODEL);
      await before({ page });
      const drive = await newDrive(page);
      if (table) await makeTable(page, drive, table);
      let shots = 0;

      for (const message of messages) {
        const began = Date.now();
        const answer: Answer = {
          outcome: 'broke off',
          minutes: 0,
          turns: [],
          results: [],
        };
        result.answers.push(answer);
        const [turns, results] = [proxy.turns.length, proxy.results.length];
        log({ message });

        try {
          await inTime(sendChatMessage(page, message), 4 * FROZEN_MS);
          answer.outcome = await untilItEnds(
            Math.min(began + MINUTES * 60_000, DEADLINE),
          );
        } catch (error) {
          if (!(error instanceof Frozen)) throw error;
          answer.outcome = 'page froze';
        } finally {
          answer.minutes = (Date.now() - began) / 60_000;
          answer.turns = proxy.turns.slice(turns);
          answer.results = proxy.results.slice(results);
          log({ ended: answer.outcome });
        }

        if (answer.outcome !== 'finished') break;
      }

      proxy.stop();
      if (result.answers.at(-1)?.outcome === 'page froze')
        throw new Frozen(
          'what was made could not be opened, its code is in turn-*-answer.jsonl',
        );
      await shoot('end');
      const { tree, apps, tables } = await inTime(
        readDrive(page, drive),
        90_000,
      );
      writeFileSync(join(folder, 'drive.txt'), tree.join('\n'));
      result.tree = tree;

      for (const [i, app] of apps.entries()) {
        writeFileSync(join(folder, `app-${i}.js`), app.source);
        result.apps.push(await inTime(openApp(page, app), 120_000));
        await shoot(`app-${i}`);
      }

      if (table) {
        const names = table.rows.map(({ name }) => String(name));
        const copies = tables.filter(
          each =>
            !(each.in === drive && each.name === table.name) &&
            (each.name === table.name ||
              each.rows.some(row => names.includes(row))),
        );
        result.existing = {
          name: table.name,
          rows: names.length,
          shown: names.filter(name =>
            result.apps.some(app => app.all.includes(name)),
          ).length,
          copies: copies.map(each => `${each.name} ${each.rows.length} rows`),
        };
        const own = tables.find(
          each => each.in === drive && each.name === table.name,
        );
        if (own && apps.length)
          Object.assign(
            result.existing,
            await inTime(pressForRow(page, own.subject), 120_000),
          );
        result.existing.asked ||= result.apps.some(app => app.asked);
        await shoot('pressed');
      }

      async function shoot(name: string) {
        await page
          .screenshot({ path: join(folder, `${name}.png`), timeout: 10_000 })
          .catch(() => undefined);
      }

      async function untilItEnds(until: number): Promise<string> {
        const first = proxy.turns.length;
        let quiet = 0;

        while (Date.now() < until) {
          await new Promise(resolve => setTimeout(resolve, LOOK_MS));
          if (crashed || (await inTime(showsCrash(page))))
            return 'page crashed';
          const turns = proxy.turns.slice(first);
          if (
            turns.some(each => each.promptTokens > (each.contextLength ?? 1e9))
          )
            return 'prompt above the context length';
          if (shots++ % 10 === 0)
            await shoot(`shot-${String(shots).padStart(3, '0')}`);

          // Between two turns the tools are at work.
          const working =
            proxy.busy() ||
            (await inTime(
              page.getByTitle('Stop generating').first().isVisible(),
            ));
          quiet = working ? 0 : quiet + 1;
          if (turns.length === 0 && quiet >= SILENT) return 'did not start';
          if (turns.length > 0 && quiet >= QUIET)
            return turns.at(-1)!.problem ? 'broke off' : 'finished';
        }

        return Date.now() >= DEADLINE
          ? 'cut off, the whole run was out of time'
          : 'out of time';
      }
    } catch (error) {
      result.trouble = String(error);
      // A stuck page goes on for as long as its browser is there. The next case
      // gets another one, as this one failed.
      if (error instanceof Frozen)
        await inTime(
          (page.context().browser() ?? page.context()).close(),
        ).catch(() => undefined);
      throw error;
    } finally {
      save(result);
      proxy.stop();
      proxy.close();
      fake?.close();
    }
  });

function save(result: CaseResult) {
  writeFileSync(join(OUT, result.id, 'result.json'), JSON.stringify(result));
  writeSummary(
    OUT,
    [
      MODEL,
      THINK
        ? `thinking forced ${THINK === '1' ? 'on' : 'off'}`
        : 'thinking as the app asks',
      `${MINUTES} min per message`,
      ...(Number.isFinite(TOTAL_MINUTES)
        ? [`${TOTAL_MINUTES} min in all`]
        : []),
      COMMIT ?? 'unknown commit',
      new Date().toISOString().slice(0, 10),
    ].join(', '),
    chosen.map(each => each.id),
  );
}

/** A drive no server hosts, as with a free account, for this case alone. */
async function newDrive(page: Page): Promise<string> {
  const drive = await page.evaluate(
    async () =>
      (
        await window.store.createDrive('Live', {
          personal: false,
          unhosted: true,
        })
      ).subject,
  );
  await openSubject(page, drive);
  await page.getByRole('button', { name: 'Set as current drive' }).click();
  await expect(currentDriveTitle(page)).toHaveText('Live');

  return drive;
}

/** The table a case starts from, made as the app makes one, with a saved view
 *  as most tables have. */
const makeTable = (page: Page, drive: string, spec: Case['table'] & object) =>
  page.evaluate(
    async ({ parent, given }) => {
      const { buildTableFromSpec, resolveOntologyParent } =
        window.atomicE2E!.createTableFromSpec;
      const store = window.store;
      const ontology = await store.getResource(
        await resolveOntologyParent(store, parent),
      );
      await buildTableFromSpec(
        store,
        { ...given, views: [{ name: 'Alles', kind: 'table', default: true }] },
        {
          parent,
          driveSubject: parent,
          addToOntology: async resource => {
            await resource.save();
            await ontology.push(
              'https://atomicdata.dev/properties/classes',
              [resource.subject],
              true,
            );
            await ontology.save();
          },
        },
      );
    },
    { parent: drive, given: spec },
  );

/** As an app of ours that is busy with something that never ends. */
const freeze = (page: Page) =>
  page.evaluate(() => {
    setTimeout(() => {
      for (;;);
    });
  });

/** The whole page made way for an error. */
const showsCrash = (page: Page) =>
  page
    .getByRole('button', { name: 'Clear error' })
    .first()
    .isVisible()
    .catch(() => false);

interface AppInDrive {
  subject: string;
  name: string;
  source: string;
  rows: string[];
}

/** A table with the names of its rows. */
interface TableInDrive {
  subject: string;
  in: string;
  name: string;
  rows: string[];
}

/** What is in the drive by name, and the apps in it with their code. */
const readDrive = (page: Page, drive: string) =>
  page.evaluate(async root => {
    const store = window.store;
    const tree: string[] = [];
    const apps: AppInDrive[] = [];
    const tables: TableInDrive[] = [];

    const under = async (value: string) =>
      (
        await store.queryLocalDb({
          property: 'https://atomicdata.dev/properties/parent',
          value,
        })
      )?.subjects ?? [];

    const classesOf = async (subject: string) => {
      const resource = await store.getResource(subject);

      return Promise.all(
        resource
          .getClasses()
          .map(async each => (await store.getResource(each)).title),
      );
    };

    /** By the name of the property, which has another subject per drive. */
    const valueOf = async (subject: string, shortname: string) => {
      for (const [property, value] of (
        await store.getResource(subject)
      ).getEntries())
        if (
          (await store.getResource(property)).get(
            'https://atomicdata.dev/properties/shortname',
          ) === shortname
        )
          return value;
    };

    /** Without the saved views, which are under the table too. */
    const rowsOf = async (table: string) => {
      const rowClass = (await store.getResource(table)).get(
        'https://atomicdata.dev/properties/classtype',
      );
      const all = await Promise.all(
        (await under(table)).map(each => store.getResource(each)),
      );

      return all.filter(row => row.hasClasses(String(rowClass)));
    };

    const walk = async (subject: string, depth: number) => {
      for (const child of await under(subject)) {
        const { title } = await store.getResource(child);
        const classes = await classesOf(child);
        tree.push(`${'  '.repeat(depth)}${title} [${classes.join()}]`);
        const entrypoint = await valueOf(child, 'entrypoint');

        if (classes.some(c => /^table$/i.test(c)))
          tables.push({
            subject: child,
            in: subject,
            name: title,
            rows: (await rowsOf(child)).map(row => row.title),
          });

        if (typeof entrypoint === 'string') {
          const rows: string[] = [];
          for (const table of await under(child))
            if ((await classesOf(table)).some(c => /^table$/i.test(c)))
              rows.push(
                `${(await store.getResource(table)).title} ${(await rowsOf(table)).length} rows`,
              );
          apps.push({
            subject: child,
            name: title,
            source: String((await valueOf(entrypoint, 'plugin-source')) ?? ''),
            rows,
          });
        }

        if (depth < 3) await walk(child, depth + 1);
      }
    };

    await walk(root, 0);

    return { tree, apps, tables };
  }, drive);

/** Says yes as long as the person is asked something, and tells whether they
 *  were. An app asks for one table after the other. */
async function sayYes(page: Page): Promise<boolean> {
  const yes = page
    .getByRole('dialog')
    .getByRole('button', { name: 'Allow', exact: true });

  for (let asked = 0; asked < 6; asked++) {
    const isThere = await yes.waitFor({ timeout: 3000 }).then(
      () => true,
      () => false,
    );
    if (!isThere) return asked > 0;
    await yes.click();
    await yes.waitFor({ state: 'hidden' });
    await page.waitForTimeout(2000);
  }

  return true;
}

/** Opens an app as the person would find it, and says what is there. */
async function openApp(page: Page, app: AppInDrive): Promise<AppFound> {
  const found = { name: app.name, rows: app.rows, shows: '', all: '' };

  try {
    await openSubject(page, app.subject);
    const main = page.locator('main');
    const frame = main.locator('iframe');
    const anyway = main.getByRole('button', { name: 'Open it anyway' });
    const unfinished = main.getByText(
      /still being built|seems to have stopped/,
    );
    await expect(frame.or(unfinished).first()).toBeVisible({ timeout: 20_000 });
    const finished = !(await unfinished.isVisible());
    if (!finished && !(await anyway.isVisible()))
      return { ...found, opens: 'unfinished, without code' };
    if (!finished) await anyway.click();

    // Its own requests, and an error that comes a little later.
    await page.waitForTimeout(3000);
    // An app about a table that was there asks as soon as it reads it.
    const asked = await sayYes(page);
    const shows = await main
      .frameLocator('iframe')
      .locator('body')
      .innerText({ timeout: 10_000 });
    const error = main.getByRole('alert').filter({ hasText: 'hit an error' });
    const opens = (await error.isVisible())
      ? `error: ${await error.locator('pre').textContent()}`
      : 'opens without an error';

    return {
      ...found,
      shows: shows.slice(0, 300),
      all: shows,
      asked,
      opens: finished ? opens : `unfinished, ${opens}`,
    };
  } catch (error) {
    return { ...found, opens: `does not open: ${String(error)}` };
  }
}

/** Presses the buttons of the app that is open, one after the other, until a
 *  row of `table` is different, and says yes when the person is asked. */
async function pressForRow(page: Page, table: string) {
  const rows = () =>
    page.evaluate(async value => {
      const found = await window.store.queryLocalDb({
        property: 'https://atomicdata.dev/properties/parent',
        value,
      });
      const all = (found?.subjects ?? []).map(async subject => [
        subject,
        (await window.store.getResource(subject)).getEntries(),
      ]);

      return JSON.stringify(await Promise.all(all));
    }, table);

  const first = await rows();
  const buttons = page
    .locator('main')
    .frameLocator('iframe')
    .getByRole('button');
  let asked = false;

  for (let i = 0; i < Math.min(await buttons.count(), 8); i++) {
    await buttons
      .nth(i)
      .click({ timeout: 3000 })
      .catch(() => undefined);

    if (await sayYes(page)) asked = true;

    if ((await rows()) !== first) return { asked, changed: true };
  }

  return { asked, changed: false };
}
