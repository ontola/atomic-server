import { test, expect } from './fixtures';
import { openAISidebar, sendChatMessage } from './ai-mock';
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
