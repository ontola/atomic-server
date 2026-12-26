import { test, expect } from './fixtures';
import { openAISidebar, sendChatMessage } from './ai-mock';
import { expectCodeFrame, fakeOllama, useModel } from './ollama-mock';
import {
  before,
  enableFakeSentry,
  FRONTEND_URL,
  openAccountMenu,
} from './test-utils';

test.beforeEach(async ({ page }) => {
  await page.route('http://localhost:3030/api/me', route =>
    route.fulfill({ status: 204 }),
  );
});
test.beforeEach(before);

test('feedback in the sidebar More menu highlights on hover', async ({
  page,
}) => {
  // Feedback is offered only where it can be sent: a fake Sentry project.
  await enableFakeSentry(page);
  await page.reload();
  const menu = await openAccountMenu(page);
  const feedback = menu.getByRole('menuitem', {
    name: 'Feedback',
    exact: true,
  });
  await page.mouse.move(1000, 300);
  const resting = await feedback.evaluate(
    el => getComputedStyle(el).backgroundColor,
  );
  await feedback.hover();
  await expect
    .poll(() => feedback.evaluate(el => getComputedStyle(el).backgroundColor))
    .not.toBe(resting);
});

const REPLY = 'Hello from the local model.';

test('one click on Ollama in the settings is enough to chat with it', async ({
  page,
  browserDiagnostics,
}) => {
  let probes = 0;
  let running = true;
  const chatModels: string[] = [];

  await page.route('http://localhost:11434/api/**', async route => {
    const path = new URL(route.request().url()).pathname;

    if (path === '/api/tags') {
      probes++;

      // What the app sees when something else answers on Ollama's port.
      return route.fulfill({
        json: running
          ? {
              models: [
                { name: 'nomic-embed-text', model: 'nomic-embed-text' },
                // First by name, but it cannot use tools.
                { name: 'gemma:test', model: 'gemma:test' },
                { name: 'qwen:test', model: 'qwen:test' },
              ],
            }
          : {},
      });
    }

    if (path === '/api/show') {
      const { model } = route.request().postDataJSON();

      return route.fulfill({
        json: {
          capabilities:
            model === 'qwen:test' ? ['completion', 'tools'] : ['completion'],
        },
      });
    }

    const body = route.request().postDataJSON();
    chatModels.push(body.model);

    return route.fulfill({
      contentType: 'application/x-ndjson',
      body: `${JSON.stringify({
        model: body.model,
        created_at: new Date().toISOString(),
        message: { role: 'assistant', content: REPLY },
        done: true,
        done_reason: 'stop',
        prompt_eval_count: 10,
        eval_count: 5,
      })}\n`,
    });
  });
  // An atomic.place account with AI: it must not take over from Ollama.
  await page.route('https://portal.example/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    // An account without an identity: no backup and no link.
    if (path === '/api/recovery-secret') return route.fulfill({ status: 204 });
    if (path === '/api/agent-link') return route.fulfill({ json: null });

    return route.fulfill({
      json:
        path === '/api/ai/status'
          ? {
              enabled: true,
              consent: true,
              model: 'included/model',
              paid: true,
              allowance_micros: 5_000_000,
              remaining_micros: 5_000_000,
              used_micros: 0,
              resets_at: 1790812800,
            }
          : path === '/api/me'
            ? { email: 'ollama@example.com' }
            : [],
    });
  });
  await page.addInitScript(() => {
    if (
      window !== window.top ||
      !['http:', 'https:'].includes(window.location.protocol)
    )
      return;

    (
      window as Window & { __ATOMIC_MANAGED__?: { portalUrl: string } }
    ).__ATOMIC_MANAGED__ = { portalUrl: 'https://portal.example' };
  });

  const drive = page.url();

  const openAISettings = async () => {
    await page.goto(`${FRONTEND_URL}/app/settings`);

    if (await page.locator('script[src*="/@vite/client"]').count()) {
      browserDiagnostics.expect(
        'error',
        /Each child in a list should have a unique.*key.*AISettings/s,
        'Existing Wuchale React key warning when expanding AI settings in Vite',
        1,
        undefined,
        { optional: true },
      );
    }

    await page.getByText('AI', { exact: true }).click();
  };

  await openAISettings();
  const picker = page.getByRole('radiogroup', { name: 'AI provider' });
  await expect(
    picker.getByRole('radio', { name: 'atomic.place (included)' }),
  ).toBeChecked();
  expect(probes).toBe(0);

  await picker.getByRole('radio', { name: 'Ollama' }).click();
  await expect(picker.getByLabel('Ollama URL')).toHaveValue(
    'http://localhost:11434',
  );
  await expect(picker.getByRole('combobox')).toHaveValue('qwen:test');
  expect(probes).toBeGreaterThan(0);

  await page.goto(drive);
  await sendChatMessage(page, 'Hello');
  const sidebar = page.getByTestId('ai-sidebar');
  // Not the whole sidebar: the mocked title of the chat is the same text.
  await expect(
    sidebar.getByTestId('ai-message-text').getByText(REPLY),
  ).toBeVisible();
  await expect(
    sidebar.getByRole('button', { name: 'AI settings' }),
  ).toHaveCount(0);
  expect(new Set(chatModels)).toEqual(new Set(['qwen:test']));

  // The choice survives a reload, also while Ollama is not running. Going to
  // the included AI is offered, never done silently.
  running = false;
  await openAISettings();
  await expect(picker.getByRole('radio', { name: 'Ollama' })).toBeChecked();
  await page.goto(drive);
  await openAISidebar(page);
  await expect(
    sidebar.getByText("Can't reach Ollama at http://localhost:11434."),
  ).toBeVisible();
  await sidebar
    .getByRole('button', { name: 'Use atomic.place', exact: true })
    .click();
  await expect(sidebar.getByText("Can't reach Ollama")).toHaveCount(0);
  await openAISettings();
  await expect(
    picker.getByRole('radio', { name: 'atomic.place (included)' }),
  ).toBeChecked();
});

test('a reply that Ollama breaks off says so, and can go on', async ({
  page,
  browserDiagnostics,
}) => {
  expectCodeFrame(browserDiagnostics);
  browserDiagnostics.expect(
    'warning',
    /^Failed to parse NDJSON line: ZodError/,
    'The provider package reports the line with the error, twice.',
    2,
  );
  browserDiagnostics.expect(
    'error',
    /Ollama could not read what the model wrote, or stopped halfway/,
    'The AI SDK and the chat each log the failed reply.',
    2,
  );
  const broken = () => ({
    text: 'Now the table: ',
    error: 'XML syntax error on line 15: unexpected EOF',
  });
  const model = await fakeOllama([
    () => ({
      calls: [
        {
          name: 'run_code',
          arguments: {
            code: "return (await tools.sh({ script: 'echo made', description: 'Makes it' })).trim()",
          },
        },
      ],
    }),
    broken,
    // The same step once more, by itself.
    broken,
    () => ({ text: 'The table is there.' }),
  ]);

  try {
    await useModel(page, model.url);
    await page.reload();
    await sendChatMessage(page, 'Make me a table');
    await model.next();
    await model.next();
    await model.next();
    const alert = page.getByRole('alert').filter({ hasText: 'No answer from' });
    await expect(alert).toContainText('XML syntax error on line 15');

    await alert.getByRole('button', { name: 'Try again' }).click();
    await model.next();
    await expect(page.getByText('The table is there.')).toBeVisible();
    await expect(alert).toHaveCount(0);
    // It went on from the step that worked, instead of starting over.
    expect(JSON.stringify(model.requests.at(-1)!.messages)).toContain(
      '\\"result\\":\\"made\\"',
    );
  } finally {
    model.close();
  }
});

test('an answer that gets too long is cut off, says so, and can go on', async ({
  page,
}) => {
  const circles = 'So that is 22 steps, and I have 20. Wait.\n\n'.repeat(3000);
  const model = await fakeOllama([
    () => ({
      thinking: circles,
      parts: { chars: 40, everyMs: 0 },
      doneReason: 'length',
    }),
    () => ({ text: 'The table is there.' }),
  ]);

  try {
    await useModel(page, model.url);
    await page.reload();
    await sendChatMessage(page, 'Make me a table');
    await model.next();
    const alert = page
      .getByRole('alert')
      .filter({ hasText: 'The model was stopped halfway' });
    await expect(alert).toBeVisible({ timeout: 60_000 });
    await expect(alert).not.toContainText('No answer from');
    expect(model.requests).toHaveLength(1);
    expect(model.requests[0].options).toMatchObject({ num_predict: 24_576 });
    expect(model.requests[0].think).toBe(true);

    await alert.getByRole('button', { name: 'Try again' }).click();
    await model.next();
    await expect(page.getByText('The table is there.')).toBeVisible();
    await expect(alert).toHaveCount(0);
    const sent = JSON.stringify(model.requests[1].messages);
    expect(sent).toContain('Your last answer was cut off');
    expect(sent).not.toContain('that is 22 steps');
  } finally {
    model.close();
  }
});

test('an edit that waits for a review leaves the chat input free', async ({
  page,
}) => {
  const drive = await page.evaluate(() => window.store.getDrive()!);
  const model = await fakeOllama([
    () => ({
      calls: [
        {
          name: 'sh',
          arguments: {
            script: `set ${drive} description="For the weekend"`,
            description: 'Describing the drive',
          },
        },
      ],
    }),
    () => ({ text: 'It has a description.' }),
    () => ({ text: 'You are welcome.' }),
  ]);

  try {
    await useModel(page, model.url);
    await page.reload();
    await sendChatMessage(page, 'Describe this drive');
    await model.next();
    await model.next();
    await expect(page.getByText('It has a description.')).toBeVisible();

    const sidebar = page.getByTestId('ai-sidebar');
    const review = page.getByRole('button', { name: 'Review 1 edit' });
    const send = sidebar.getByTitle('Send');
    await sidebar.locator('[contenteditable="true"]').click();
    await page.keyboard.type('Thanks');

    for (const [width, height] of [
      [1280, 720],
      [390, 844],
    ]) {
      await page.setViewportSize({ width, height });
      // Each of them can be clicked: nothing is on top of it.
      for (const button of [
        review,
        send,
        sidebar.getByTitle('Attach file'),
        sidebar.locator('[contenteditable="true"]'),
      ])
        await button.click({ trial: true, timeout: 5000 });
    }

    await send.click();
    await model.next();
    await expect(page.getByText('You are welcome.')).toBeVisible();

    // It belongs to the chat, and is not on top of the page without it.
    await sidebar.getByTitle('Close AI Sidebar').click();
    await expect(review).not.toBeInViewport();
  } finally {
    model.close();
  }
});
