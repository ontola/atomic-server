/**
 * Encrypted conversations: one person starts a DM with another by their
 * Atomic ID, and both read and answer it. The other person finds it without
 * being told, through the server's `/conversations`. That the server only
 * ever holds ciphertext is covered in `atomic_lib::conversation`.
 */
import { test, expect, type Page } from './fixtures';
import {
  before,
  devDrive,
  installCommitWatcher,
  openSubject,
  SERVER_URL,
  timestamp,
  typeInSearch,
} from './test-utils';

const chatInput = (page: Page) => page.getByLabel('Chat input');

async function agentSubject(page: Page): Promise<string> {
  await page.waitForFunction(() => !!window.store?.getAgent()?.subject);

  return page.evaluate(() => window.store.getAgent()!.subject!);
}

/** Waits until `agent` has published its encryption key, so it can be
 *  messaged. The app does that shortly after start. */
async function waitForEncryptionKey(agent: string) {
  await expect
    .poll(
      async () => {
        const res = await fetch(`${SERVER_URL}/${agent}`, {
          headers: { Accept: 'application/ad+json' },
        }).catch(() => undefined);

        if (!res?.ok) return false;

        return (await res.text()).includes('encryptionKey');
      },
      { timeout: 30_000 },
    )
    .toBe(true);
}

async function send(page: Page, text: string) {
  await chatInput(page).fill(text);
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.getByText(text)).toBeVisible({ timeout: 15_000 });
}

test.describe('conversations', () => {
  test.beforeEach(before);

  test('two people message each other, encrypted', async ({
    page,
    browser,
  }) => {
    test.slow();

    const bobContext = await browser.newContext();
    const bob = await bobContext.newPage();
    await installCommitWatcher(bob);
    await devDrive(bob);
    const bobSubject = await agentSubject(bob);
    await waitForEncryptionKey(bobSubject);

    // Alice can reach New message even before her first conversation.
    const emptyMessages = page.getByTestId('messages-panel');
    await expect(emptyMessages.getByRole('status')).toHaveText(
      'No messages yet.',
    );
    await emptyMessages
      .getByRole('button', { name: 'Messages', exact: true })
      .click();
    await expect(
      page.getByRole('main').getByRole('button', { name: 'New message' }),
    ).toBeVisible();

    // Start the conversation from Bob's agent page.
    await openSubject(page, bobSubject);
    await expect(
      page.getByRole('button', { name: 'Send message' }),
    ).toBeVisible({
      timeout: 30_000,
    });
    await page.getByRole('button', { name: 'Send message' }).click();
    await expect(page.getByText('End-to-end encrypted')).toBeVisible({
      timeout: 30_000,
    });
    const hello = `Hello Bob ${timestamp()}`;
    await send(page, hello);

    // Bob finds it in his Messages panel without a link, and reads it.
    await bob.reload();
    const messages = bob.getByTestId('messages-panel');
    const item = messages.getByTestId('conversation-item').first();
    await expect(item).toBeVisible({ timeout: 30_000 });
    await expect(
      messages.getByRole('button', { name: /Search messages|New message/ }),
    ).toHaveCount(0);
    await messages
      .getByRole('button', { name: 'Messages', exact: true })
      .click();
    await expect(bob).toHaveURL(/\/app\/messages/);
    const inbox = bob.getByRole('main');
    const search = inbox.getByRole('searchbox', { name: 'Search messages' });
    const conversation = inbox.getByTestId('conversation-item').first();
    await expect(conversation).toHaveAttribute(
      'href',
      (await item.getAttribute('href'))!,
    );
    await search.fill('no such person');
    await expect(conversation).toHaveCount(0);
    // Starting a new conversation stays available even with no matches.
    await inbox.getByRole('button', { name: 'New message' }).click();
    const dialog = bob.getByRole('dialog');
    await expect(dialog.getByRole('textbox', { name: 'Who' })).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(search).toHaveValue('no such person');
    await search.press('Escape');
    await expect(search).toHaveValue('');
    await conversation.click();
    await expect(bob.getByText(hello)).toBeVisible({ timeout: 30_000 });

    // And his answer reaches Alice while she has the conversation open.
    const reply = `Hi Alice ${timestamp()}`;
    await send(bob, reply);
    await expect(page.getByText(reply)).toBeVisible({ timeout: 30_000 });

    // A conversation is stored as a drive, but picking it in ⌘K only opens it.
    const conversationUrl = page.url();
    const drive = await page.evaluate(() => window.store.getDrive());
    const bobName = await page.evaluate(
      async subject => (await window.store.getResource(subject)).title,
      bobSubject,
    );
    await openSubject(page, drive!);
    await typeInSearch(page, bobName);
    const palette = page.getByTestId('overlay-panel');
    const hit = palette.locator('[data-index]').filter({ hasText: bobName });
    await expect(hit).toHaveCount(1);
    await expect(palette.getByText('Switch to this drive')).toHaveCount(0);
    await hit.click();
    await expect(page).toHaveURL(conversationUrl);
    await expect(page.getByText(reply)).toBeVisible({ timeout: 30_000 });
    expect(await page.evaluate(() => window.store.getDrive())).toBe(drive);

    await bobContext.close();
  });
});
