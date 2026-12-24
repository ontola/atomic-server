import { test, expect, type Page } from '@playwright/test';
import { installEmptyDiscoveryRoom } from './fixtures';
import {
  devDrive,
  FRONTEND_URL,
  makeDrivePublic,
  sideBarDriveSwitcher,
  useUnhostedDrive,
  waitForSynced,
} from './test-utils';

test.beforeEach(async ({ context }) => {
  await installEmptyDiscoveryRoom(context);
});

/** Fills the open, empty drive with the first starter (Student). */
async function useFirstStarter(page: Page) {
  const start = page.getByLabel('Start this drive');
  await expect(start).toBeVisible({ timeout: 30000 });
  // A new drive opens with its title in edit mode. Leave it first: its blur
  // reflows the header, and a click that starts during that reflow is lost.
  await page.mouse.click(1100, 400);
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.tagName))
    .not.toBe('TEXTAREA');
  await start
    .getByRole('button', { name: 'Use this starter', exact: true })
    .first()
    .click();
  // The drive is no longer empty, so the block goes away.
  await expect(start).toHaveCount(0, { timeout: 60000 });
}

/** Opens Flashcards and answers one card, which the app saves on the card. */
async function answerFlashcard(page: Page) {
  await page.getByRole('link', { name: 'Flashcards' }).first().click();
  const app = page.frameLocator('iframe[title="App"]');
  await expect(app.getByText('4 cards to review')).toBeVisible({
    timeout: 60000,
  });
  await app.getByRole('button', { name: 'Show answer' }).click();
  await app.getByRole('button', { name: /^Good/ }).click();
  await expect(app.getByText('3 cards to review')).toBeVisible();
  await expect(app.getByRole('alert')).toBeHidden();

  return app;
}

test('a new drive is made without asking and opens empty, with ways to start', async ({
  page,
}) => {
  test.setTimeout(120000);
  await devDrive(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${FRONTEND_URL}/app/new-drive`);

  // No form: the drive is made on load, and no gallery or preview is offered.
  await expect(page).not.toHaveURL(/new-drive/, { timeout: 60000 });
  await expect(page.getByLabel('Drive name')).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Preview template' }),
  ).toHaveCount(0);
  await expect(page.getByLabel('Include example content')).toHaveCount(0);

  // The drive is empty, and says what can go in it.
  await expect(page.getByTestId('current-drive-title')).toHaveText('My drive', {
    timeout: 30000,
  });
  const start = page.getByLabel('Start this drive');
  await expect(start).toBeVisible({ timeout: 30000 });

  for (const label of ['Document', 'Table', 'Canvas']) {
    await expect(start.getByRole('button', { name: label })).toBeVisible();
  }

  for (const title of ['Student', 'Household', 'Freelancer', 'Team', 'Event']) {
    await expect(start.getByText(new RegExp(`\\s${title}$`))).toBeVisible();
  }

  await expect(start.getByText('Welcome to Atomic')).toHaveCount(0);
});

test('a starter fills the empty drive it is chosen in, with checklists', async ({
  page,
}) => {
  test.setTimeout(120000);
  await devDrive(page);
  await page.goto(`${FRONTEND_URL}/app/new-drive`);
  await expect(page).not.toHaveURL(/new-drive/, { timeout: 60000 });
  const drive = await page.evaluate(() => window.store.getDrive()!);

  await useFirstStarter(page);
  await expect(
    page.getByRole('link', { name: 'Lecture notes' }).first(),
  ).toBeVisible();

  const result = await page.evaluate(async parent => {
    const store = window.store;
    const children = await store.queryLocalDb({
      property: 'https://atomicdata.dev/properties/parent',
      value: parent,
    });
    const names: unknown[] = [];

    for (const subject of children?.subjects ?? [])
      names.push(
        (await store.getResource(subject)).get(
          'https://atomicdata.dev/properties/name',
        ),
      );

    return { drive: store.getDrive(), names };
  }, drive);
  // It went into this drive, not a new one.
  expect(result.drive).toBe(drive);
  expect(result.names).toEqual(
    expect.arrayContaining(['Assignments', 'Lecture notes', 'Flashcards']),
  );

  await page.getByRole('link', { name: 'Lecture notes' }).first().click();
  await expect(
    page.locator('ul[data-type="taskList"] input[type="checkbox"]'),
  ).toHaveCount(2, { timeout: 30000 });

  // The app in it finds its table, and an answer is still there after a reload.
  const written = page.waitForResponse(
    response => response.url().endsWith('/app-write') && response.ok(),
  );
  const app = await answerFlashcard(page);
  await written;
  await page.reload();
  await expect(app.getByText('3 cards to review')).toBeVisible({
    timeout: 60000,
  });
});

// The guest keeps their own drive open. The app has to be read, signed and run
// for the drive it lives in, or its frame says it does not belong there. It is
// someone else's app, so it opens after a click, once per version of its code.
test('an app opened from a link works while another drive is open, read-only', async ({
  page,
  browser,
}) => {
  test.setTimeout(180000);
  await devDrive(page);
  await page.goto(`${FRONTEND_URL}/app/new-drive`);
  await expect(page).not.toHaveURL(/new-drive/, { timeout: 60000 });
  await useFirstStarter(page);
  await makeDrivePublic(page);
  await page.getByRole('link', { name: 'Flashcards' }).first().click();
  const ownApp = page.frameLocator('iframe[title="App"]');
  await expect(ownApp.getByText('4 cards to review')).toBeVisible({
    timeout: 60000,
  });
  await waitForSynced(page);
  const link = page.url();
  const ownerDrive = await page.evaluate(() => window.store.getDrive());

  const context = await browser.newContext({ deviceScaleFactor: 2 });

  try {
    await installEmptyDiscoveryRoom(context);
    const guest = await context.newPage();
    await devDrive(guest);
    const guestDrive = await guest.evaluate(() => window.store.getDrive());
    expect(guestDrive).not.toBe(ownerDrive);

    await guest.goto(link);
    const open = guest.getByRole('button', { name: 'Open app', exact: true });
    await expect(open).toBeVisible({ timeout: 60000 });
    await expect(guest.locator('iframe[title="App"]')).toHaveCount(0);
    await open.click();
    const app = guest.frameLocator('iframe[title="App"]');
    await expect(app.getByText('4 cards to review')).toBeVisible({
      timeout: 60000,
    });
    expect(await guest.evaluate(() => window.store.getDrive())).toBe(
      guestDrive,
    );

    // Reading is all they may do: the app's write is refused, nothing changes.
    await app.getByRole('button', { name: 'Show answer' }).click();
    await app.getByRole('button', { name: /^Good/ }).click();
    await expect(app.getByRole('alert')).toContainText(
      'You can only view this, not change it.',
    );
    await expect(app.getByText('4 cards to review')).toBeVisible();

    await guest.reload();
    await expect(app.getByText('4 cards to review')).toBeVisible({
      timeout: 60000,
    });
    await expect(open).toHaveCount(0);

    await page.reload();
    await expect(ownApp.getByText('4 cards to review')).toBeVisible({
      timeout: 60000,
    });

    // The owner changes the code, so the guest is asked again.
    const subject = new URL(link).searchParams.get('subject')!;
    await page.evaluate(async changed => {
      const { updateApp } = window.atomicE2E.tomicLib;
      await updateApp(window.store, window.store.getDrive()!, {
        app: changed,
        source:
          "export const view = ({ root }) => { root.textContent = 'The new code'; };",
      });
    }, subject);
    await waitForSynced(page);
    await guest.reload();
    await expect(guest.getByText(/^Open “.*” again\?$/)).toBeVisible({
      timeout: 60000,
    });
    await expect(guest.locator('iframe[title="App"]')).toHaveCount(0);
    await open.click();
    await expect(app.getByText('The new code')).toBeVisible({ timeout: 60000 });
  } finally {
    await context.close();
  }

  // They made the change themselves, so nothing asks them.
  await page.reload();
  await expect(ownApp.getByText('The new code')).toBeVisible({
    timeout: 60000,
  });
});

/**
 * The same app where no server holds the drive: its code comes from the drive
 * and its frame is a file of the build. Only a page served by atomic-server has
 * the CSP that left such an app blank, so this says nothing against Vite.
 */
test("a starter's app works in a drive without a server", async ({ page }) => {
  test.setTimeout(120000);
  const blocked: string[] = [];
  page.on('console', message => {
    if (/Content.Security.Policy/i.test(message.text()))
      blocked.push(message.text());
  });
  await devDrive(page);
  await useUnhostedDrive(page);
  const asked: string[] = [];
  page.on('request', request => {
    const { pathname } = new URL(request.url());
    if (/^\/(plugin-view-token|plugin-ui|app-|commit)/.test(pathname))
      asked.push(pathname);
  });
  await page.goto(FRONTEND_URL);
  await useFirstStarter(page);
  const app = await answerFlashcard(page);
  await page.reload();
  await expect(app.getByText('3 cards to review')).toBeVisible({
    timeout: 60000,
  });
  expect(asked).toEqual([]);
  expect(blocked).toEqual([]);
});

test('the drive switcher makes a drive straight away, without a dialog', async ({
  page,
}) => {
  await devDrive(page);
  await sideBarDriveSwitcher(page).click();
  await page.getByTestId('menu-item-new-drive').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByTestId('current-drive-title')).toHaveText('My drive', {
    timeout: 30000,
  });
  await expect(page.getByLabel('Start this drive')).toBeVisible({
    timeout: 30000,
  });
});
