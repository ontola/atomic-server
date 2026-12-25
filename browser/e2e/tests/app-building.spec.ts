import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, expect } from './fixtures';
import { ai, core } from '@tomic/lib';
import {
  before,
  currentDriveTitle,
  getCurrentSubject,
  openSubject,
} from './test-utils';
import { sendChatMessage } from './ai-mock';
import type { Page } from '@playwright/test';

type Call = { name: string; arguments: Record<string, unknown> };
type Message = { role: string; content: string };
type Reply = { calls?: Call[]; text?: string };

/**
 * A local model that follows a script: one answer per request, each held back
 * until the test calls `next()`, so what the person sees meanwhile can be
 * checked. `answers` get what the tools answered so far.
 */
async function fakeOllama(answers: ((results: string[]) => Reply)[]) {
  const requests: { options?: { num_ctx?: number }; messages: Message[] }[] =
    [];
  const waiting: (() => void)[] = [];
  const server: Server = createServer(async (request, response) => {
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Access-Control-Allow-Headers', '*');

    if (request.method === 'OPTIONS') return response.end();

    let raw = '';
    for await (const chunk of request) raw += chunk;

    if (request.url === '/api/tags')
      return response.end(
        JSON.stringify({ models: [{ name: 'qwen:test', model: 'qwen:test' }] }),
      );

    if (request.url === '/api/show')
      return response.end(
        JSON.stringify({ model_info: { 'qwen3.context_length': 262_144 } }),
      );

    const body = JSON.parse(raw);
    const step = requests.length;
    requests.push(body);
    await new Promise<void>(resolve => waiting.push(resolve));

    const results = (body.messages as Message[])
      .filter(m => m.role === 'tool')
      .map(m => m.content);
    const { calls = [], text = '' } = answers[step]?.(results) ?? {};
    const line = (value: object) =>
      response.write(
        `${JSON.stringify({
          model: 'qwen:test',
          created_at: new Date().toISOString(),
          ...value,
        })}\n`,
      );
    line({
      message: {
        role: 'assistant',
        content: text,
        tool_calls: calls.map(call => ({ function: call })),
      },
      done: false,
    });
    line({
      message: { role: 'assistant', content: '' },
      done: true,
      done_reason: 'stop',
      prompt_eval_count: 10,
      eval_count: 5,
    });
    response.end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));

  return {
    url: `http://localhost:${(server.address() as AddressInfo).port}`,
    requests,
    waiting: () => waiting.length,
    /** Lets the model give its next answer. */
    next: async () => {
      await expect.poll(() => waiting.length).toBeGreaterThan(0);
      waiting.shift()!();
    },
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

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
      columns: [{ name: 'Tegenstander', type: 'text' }],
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
  const { tegenstander } = await store.getColumns(games.rowClass);
  const field = document.createElement('input');
  const button = document.createElement('button');
  const list = document.createElement('p');
  button.textContent = 'Opslaan';
  const draw = async () => {
    const all = [...await store.getRows(moves), ...await store.getRows(games)];
    list.textContent = 'Bewaard: ' + all.map(row => row.get(notatie) ?? row.get(tegenstander)).join(', ');
  };
  button.onclick = async () => {
    const text = field.waarde.trim();
    await store.newResource({ parent: moves.table, isA: [moves.rowClass], propVals: { [notatie]: text } });
    await store.newResource({ parent: games.table, isA: [games.rowClass], propVals: { [tegenstander]: 'Oma' } });
    await draw();
  };
  await draw();
  root.append(field, button, list);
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

async function useModel(page: Page, url: string) {
  await page.addInitScript(ollama => {
    // Not in the app's own frame, which has no storage.
    if (window !== window.top) return;

    const set = (key: string, value: unknown) =>
      localStorage.setItem(key, JSON.stringify(value));
    set('atomic.ai.enabled', true);
    set('atomic.ai.setupComplete', true);
    set('atomic.ai.ollama-url', ollama);
    set('atomic.ai.defaultChatModel', { id: 'qwen:test', provider: 'ollama' });
    set('atomic.ai.shouldGenerateTitles', false);
  }, url);
}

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

const building = (page: Page) =>
  page.locator('main').getByText('This app is still being built');

const badge = (page: Page) =>
  page.getByRole('img', { name: 'Still being built' });

/** What is directly in `parent`, by name. */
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
      update(SAVES),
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
      await expect(frame.getByText('Bewaard:')).toHaveText('Bewaard: e4, Oma');
      await model.next();
      await expect(page.getByText('Klaar.')).toBeVisible();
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
