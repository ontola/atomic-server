import { ai, core, dataBrowser } from '@tomic/lib';
import { enableAIForTesting, setupAIRouteMocks } from './ai-mock';
import { expect, test, type Page } from './fixtures';
import {
  before,
  captureLauncherCommands,
  FRONTEND_URL,
  getCurrentSubject,
  newResource,
  openSearchOverlay,
  openSubject,
  reloadReconnected,
  searchInput,
  setTitle,
  waitForSearchIndex,
} from './test-utils';

const title = 'Facilitator briefing';
const answer = 'Meet in the Orangerie by the east entrance at 10 am.';
const question = 'Will we need name cards?';
const reply = 'Print name cards for each group.';
const latest = 'Bring one spare set for late arrivals.';

// Save the normal log format without opening the chat or sending an AI prompt.
async function seedChat(page: Page, response = answer) {
  return page.evaluate(
    async ({ chatClass, logClass, name, chatTitle, lines }) => {
      const store = window.store;
      const chat = await store.newResource({
        parent: await store.privateDriveSubject(),
        isA: chatClass,
        propVals: { [name]: chatTitle },
      });
      await chat.save();
      store.notifyResourceManuallyCreated(chat);
      const log = await store.newResource({
        parent: chat.subject,
        isA: logClass,
      });
      const start = Date.now() - lines.length;

      const keys = lines.map((text, i) =>
        log.addChatLogEntry({
          c: start + i,
          t: '',
          role: i % 2 ? 'assistant' : 'user',
          parts: JSON.stringify([{ type: 'text', text }]),
        }),
      );

      await log.save();
      store.notifyResourceManuallyCreated(log);

      return {
        subject: chat.subject,
        chatMessage: `${log.subject}#${keys[1]}`,
      };
    },
    {
      chatClass: ai.classes.aiChat,
      logClass: dataBrowser.classes.chatLog,
      name: core.properties.name,
      chatTitle: title,
      lines: [
        'Where should we meet for the workshop?',
        response,
        // The second message is well above the initial bottom of the chat.
        ...Array.from({ length: 10 }, (_, i) => [
          `Who is responsible for station ${i + 1}?`,
          `The group leader will provide a volunteer for station ${i + 1}.`,
        ]).flat(),
        question,
        reply,
        'How many extra copies should I bring?',
        latest,
      ],
    },
  );
}

async function searchBody(page: Page) {
  await searchInput(page).fill('orangerie');
  const result = page.getByTestId('search-chat-match');
  await expect(result).toContainText(title, { timeout: 20_000 });
  await expect(result.locator('mark')).toHaveText('Orangerie');

  return result;
}

test('a title prefix outranks a chat message in the palette and launcher', async ({
  page,
  context,
}) => {
  test.slow();
  await enableAIForTesting(page);
  await setupAIRouteMocks(page);
  await before({ page });
  const drive = await getCurrentSubject(page);
  await seedChat(page, 'The experiment used projectiles.');
  await newResource('folder', page);
  await setTitle(page, 'Project tasks');
  const subject = await getCurrentSubject(page);
  await openSubject(page, drive);
  await reloadReconnected(page);
  await waitForSearchIndex(page, 'proj');

  const search = async (target: Page) => {
    await searchInput(target).fill('proj');
    const message = target.getByTestId('search-chat-match');
    await expect(message).toContainText('projectiles', { timeout: 20_000 });
    await expect(target.locator('[data-index="0"]')).toContainText(
      'Project tasks',
    );
    await expect(message).toHaveAttribute('data-index', '1');
  };

  const launcher = await context.newPage();
  await enableAIForTesting(launcher);
  await setupAIRouteMocks(launcher);
  await launcher.setViewportSize({ width: 680, height: 460 });
  await launcher.goto(`${FRONTEND_URL}/app/launcher`);
  await search(launcher);
  const preview = launcher.getByTestId('launcher-preview');
  await expect(preview).toContainText('Project tasks');
  await searchInput(launcher).press('ArrowDown');
  await expect(preview).toContainText('projectiles');
  await searchInput(launcher).press('ArrowUp');
  await expect(preview).toContainText('Project tasks');
  const calls = await captureLauncherCommands(launcher);
  await searchInput(launcher).press('Enter');
  await expect
    .poll(() => calls.jsonValue())
    .toEqual([
      {
        command: 'launcher_open',
        path: `/app/show?${new URLSearchParams({ subject })}`,
      },
    ]);
  await launcher.close();

  await openSearchOverlay(page);
  await search(page);
  await searchInput(page).press('Enter');
  await expect(page.locator(`main[about="${subject}"]`)).toBeVisible();
});

test('find an unopened AI chat by message, preview it and jump to the match', async ({
  page,
  context,
}) => {
  test.slow();
  await enableAIForTesting(page);
  await setupAIRouteMocks(page);
  await before({ page });
  const drive = await getCurrentSubject(page);
  const { subject, chatMessage } = await seedChat(page);
  await reloadReconnected(page);
  const hit = page.locator('[data-chat-message][data-search-hit]');

  // The launcher is a fresh webview. No in-memory pages from the editor exist.
  const launcher = await context.newPage();
  await enableAIForTesting(launcher);
  await setupAIRouteMocks(launcher);
  await launcher.setViewportSize({ width: 680, height: 460 });
  await launcher.goto(`${FRONTEND_URL}/app/launcher`);
  await searchBody(launcher);
  const preview = launcher
    .getByTestId('launcher-preview')
    .getByTestId('ai-chat-preview');
  await expect(preview).toContainText(title);
  await expect(preview).toContainText(answer);

  // Only the chat and entry IDs cross the native bridge, never the query.
  const calls = await captureLauncherCommands(launcher);
  await launcher.keyboard.press('Enter');
  await expect
    .poll(() => calls.jsonValue())
    .toEqual([
      {
        command: 'launcher_open',
        path: `/app/show?${new URLSearchParams({ subject, chatMessage })}`,
      },
    ]);
  const [{ path }] = await calls.jsonValue();
  await page.evaluate(detail => {
    window.dispatchEvent(new CustomEvent('atomic-launcher-open', { detail }));
  }, path);
  await expect(hit).toContainText(answer, { timeout: 20_000 });
  await expect(hit).toBeInViewport();
  await expect(page).not.toHaveURL(/chatMessage/);

  await searchInput(launcher).fill(title);
  await expect(launcher.getByTestId('search-chat-match')).toContainText(title);
  await expect(preview).toContainText(latest);
  await launcher.close();

  // Start the main palette in a fresh document without any cached chat pages.
  await openSubject(page, drive);
  const mac = await page.evaluate(() => navigator.platform.includes('Mac'));
  await page.keyboard.press(mac ? 'Meta+k' : 'Control+k');
  const result = await searchBody(page);
  const card = page.getByTestId('ai-chat-preview');
  await expect(card).toContainText(title);
  await expect(card).toContainText(answer);
  await result.click();
  await expect(hit).toContainText(answer, { timeout: 20_000 });
  await expect(hit).toBeInViewport();

  await page.keyboard.press('Control+f');
  const find = page.getByTestId('chat-find-input');
  const count = page.getByTestId('chat-find-count');
  await expect(find).toBeFocused();
  await find.fill('name cards');
  await expect(count).toHaveText('1 / 2');
  await expect(hit).toContainText(question);
  await find.press('Enter');
  await expect(count).toHaveText('2 / 2');
  await expect(hit).toContainText(reply);
  await find.press('Shift+Enter');
  await expect(hit).toContainText(question);
  await find.press('Escape');
  await expect(find).toBeHidden();
});
