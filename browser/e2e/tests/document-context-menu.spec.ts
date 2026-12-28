/**
 * The right-click menu of a document, in a drive without a server (what a
 * free account has): the clipboard, a task, a question for the AI and a
 * comment about the selected text.
 */
import { test, expect } from './fixtures';
import {
  before,
  editableTitle,
  FRONTEND_URL,
  newResource,
  openSubject,
  timestamp,
  useUnhostedDrive,
} from './test-utils';
import { enableAIForTesting, setupScriptedToolCallMocks } from './ai-mock';
import type { Locator, Page } from '@playwright/test';

/** On the words of a line, not the chips behind them. */
const position = { x: 40, y: 10 };

const selected = (page: Page) =>
  page.evaluate(() => getSelection()?.toString().trim());

/** Selects the whole line and right-clicks on it. */
async function openMenuOn(line: Locator, text: string) {
  // The editor puts its own selection back just after it gets focus, which
  // clicks as fast as these can run into.
  await expect(async () => {
    await line.click({ clickCount: 3, position });
    expect(await selected(line.page())).toBe(text);
  }).toPass();
  await line.click({ button: 'right', position });
  await expect(line.page().getByRole('menu')).toBeVisible();
}

test.describe('document context menu', () => {
  test('copies, pastes, makes a task, asks the AI and comments', async ({
    page,
    context,
  }) => {
    const { requestBodies } = await setupScriptedToolCallMocks(page, []);
    await enableAIForTesting(page);
    await before({ page });
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], {
      origin: new URL(FRONTEND_URL).origin,
    });
    await openSubject(page, await useUnhostedDrive(page));
    await newResource('document', page);
    await expect(editableTitle(page)).toHaveRole('textbox');
    await page.keyboard.type('Plans');
    await page.keyboard.press('Enter');

    const text = `Call the plumber ${timestamp()}`;
    const editor = page.getByLabel('Rich Text Editor');
    await editor.click();
    await page.keyboard.type(text);
    await page.keyboard.press('Enter');
    await page.keyboard.type('Last line');

    const line = editor.locator('p', { hasText: text });
    const menu = page.getByRole('menu');
    const choose = (name: string) =>
      menu.getByRole('menuitem', { name }).first().click();

    // The text stays selected behind the menu, and after Escape typing goes on
    // in the document.
    await openMenuOn(line, text);
    expect(await selected(page)).toBe(text);
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(editor).toBeFocused();
    expect(await selected(page)).toBe(text);

    // Shift leaves the menu to the browser.
    await line.click({ button: 'right', position, modifiers: ['Shift'] });
    await expect(menu).toHaveCount(0);

    await openMenuOn(line, text);
    await choose('Copy');
    // Outside the selection: the cursor goes to the click.
    await editor.getByText('Last line').click({ button: 'right' });
    await expect(menu.getByRole('menuitem', { name: 'Cut' })).toHaveCount(0);
    await choose('Paste');
    await expect(editor.getByText(text)).toHaveCount(2);
    await page.keyboard.press('ControlOrMeta+z');
    await expect(editor.getByText(text)).toHaveCount(1);

    // The line becomes a checklist item with a task for me.
    await openMenuOn(line, text);
    await choose('Create task');
    const item = editor.locator('li[data-task]', { hasText: text });
    await expect(item.getByTestId('doc-task-chip')).toBeVisible();
    await line.click({ button: 'right', position });
    await expect(
      menu.getByRole('menuitem', { name: 'Open task' }),
    ).toBeVisible();
    await expect(
      menu.getByRole('menuitem', { name: 'Create task' }),
    ).toHaveCount(0);
    await page.keyboard.press('Escape');

    // The question is the person's own: nothing is sent.
    await openMenuOn(line, text);
    await choose('Ask AI');
    const sidebar = page.getByTestId('ai-sidebar');
    const quote = sidebar.getByTestId('message-context-quote');
    await expect(quote).toContainText(text);
    await expect(
      sidebar.getByTestId('message-context-atomic-resource'),
    ).toHaveText('Plans');
    await expect(sidebar.locator('[contenteditable=true]')).toBeFocused();
    expect(requestBodies).toHaveLength(0);
    await page.keyboard.type('Who is good at this?');
    await page.keyboard.press('Enter');
    await expect(sidebar.getByText('Done.', { exact: true })).toBeVisible();
    expect(requestBodies[0]).toMatch(
      new RegExp(`<quote [^>]*>\\\\n${text}\\\\n</quote>`),
    );

    // Again, in the open chat. It can be taken off.
    await openMenuOn(line, text);
    await choose('Ask AI');
    const attached = quote.filter({
      has: page.getByRole('button', { name: 'Remove' }),
    });
    await expect(attached).toHaveCount(1);
    await expect(sidebar.locator('[contenteditable=true]')).toBeFocused();
    await attached.getByRole('button', { name: 'Remove' }).click();
    await expect(attached).toHaveCount(0);

    // Twice: once with the panel closed, once behind the unsent comment.
    await openMenuOn(line, text);
    await choose('Comment');
    const input = page
      .getByTestId('comments-panel')
      .getByRole('textbox', { name: 'Chat input' });
    await expect(input).toHaveValue(`> ${text}\n\n`);
    await expect(input).toBeFocused();
    await page.keyboard.type('Which one?');
    await openMenuOn(line, text);
    await choose('Comment');
    await expect(input).toHaveValue(`> ${text}\n\nWhich one?\n\n> ${text}\n\n`);

    await page.goto(new URL('/app/my-tasks', FRONTEND_URL).href);
    await expect(
      page.getByTestId('issue-row').filter({ hasText: text }),
    ).toBeVisible({ timeout: 15_000 });
  });
});
