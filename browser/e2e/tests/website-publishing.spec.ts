import { test, expect } from '@playwright/test';
import {
  createFromCatalog,
  before,
  expandAdvancedMenu,
  waitForSynced,
} from './test-utils';
import { openWebsite } from './website-fixture';
import { publishWebsite } from './website-publish';

test('one-click website publishing, draft isolation and version recovery', async ({
  page,
  request,
}) => {
  test.slow();
  await before({ page });
  await page
    .getByRole('button', { name: 'New Document', exact: true })
    .first()
    .click();
  await page.locator('#document-editor').waitFor();
  await page.locator('#document-editor').fill('Bakery bread costs five euros.');
  const documentURL = page.url();
  await createFromCatalog(page, 'Website');
  const publish = page.getByRole('button', {
    name: 'Publish',
    exact: true,
  });
  await expect(publish).toBeEnabled({ timeout: 30000 });
  const websiteURL = page.url();
  const target = await publishWebsite(page);
  const update = page.getByRole('button', { name: 'Update', exact: true });
  const online = page.getByRole('button', { name: 'Online', exact: true });
  await expect(update).toHaveCount(0);
  await expect(publish).toHaveCount(0);
  const getPublic = () =>
    request.get(`http://127.0.0.1:${target.port}/`, {
      headers: { Host: target.host },
    });
  const visitor = await page.context().browser()!.newContext();
  const publicPage = await visitor.newPage();
  await publicPage.goto(target.toString());
  await expect(
    publicPage.getByText('Bakery bread costs five euros.'),
  ).toBeVisible();
  await visitor.close();
  await page.goto(documentURL);
  await page.locator('#document-editor').fill('Bakery bread costs six euros.');
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page.keyboard.press('Escape');
  await waitForSynced(page);
  await page.goto(websiteURL);
  await expect(
    page
      .frameLocator('iframe[title="Website preview"]')
      .getByText('Bakery bread costs six euros.'),
  ).toBeVisible();
  expect(await (await getPublic()).text()).toContain(
    'Bakery bread costs five euros.',
  );
  await expect(online).toBeEnabled();
  await update.click();
  await expect
    .poll(async () => (await getPublic()).text())
    .toContain('Bakery bread costs six euros.');
  // An update says so in passing; only the first publication opens the dialog.
  await expect(
    page.getByText('Website updated', { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(update).toHaveCount(0);
  await page.reload();
  // Both sides of the comparison are in: Online needs the published version,
  // the preview needs the draft. Only then does a missing Update mean equal.
  await expect(online).toBeEnabled();
  await expect(
    page
      .frameLocator('iframe[title="Website preview"]')
      .getByText('Bakery bread costs six euros.'),
  ).toBeVisible();
  await expect(update).toHaveCount(0);
  await online.click();
  await expect(
    page.getByRole('dialog').getByText(target.href, { exact: true }),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await expandAdvancedMenu(page);
  await page.getByTestId('menu-item-website-versions').click();
  await page
    .getByLabel('Previous version', { exact: true })
    .selectOption({ index: 2 });
  // The newest comes first, after the empty choice, and is the one online.
  const versions = page.getByLabel('Previous version', { exact: true });
  await expect(versions.locator('option')).toHaveCount(3);
  await expect(versions.locator('option').nth(1)).toContainText('(online)');
  await page
    .getByRole('button', { name: 'Restore version', exact: true })
    .click();
  await expect
    .poll(async () => (await getPublic()).text())
    .toContain('Bakery bread costs five euros.');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(update).toBeEnabled();
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await expandAdvancedMenu(page);
  await page.getByTestId('menu-item-website-unpublish').click();
  await expect.poll(async () => (await getPublic()).status()).toBe(404);
  await expect(publish).toBeEnabled();
  // A failed action must go through the Store's normal error event: toast + logging.
  const errors: string[] = [];
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.route('**/website-hosting/deployments?*', route =>
    route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({
        'https://atomicdata.dev/properties/description':
          'Publishing is temporarily unavailable.',
      }),
    }),
  );
  await publish.click();
  await expect(
    page.getByText('Publishing is temporarily unavailable.', { exact: true }),
  ).toBeVisible();
  await expect
    .poll(() =>
      errors.some(text =>
        text.includes('Publishing is temporarily unavailable.'),
      ),
    )
    .toBe(true);
  expect(await (await getPublic()).status()).toBe(404);
});

test('asks before something from another drive goes online, and goes offline in the Trash', async ({
  page,
  request,
}) => {
  test.slow();
  await before({ page });
  const site = await page.evaluate(async () => {
    const store = window.store;
    const { core } = window.atomicE2E.tomicLib;
    const { createWebsite } = window.atomicE2E.websiteModel;
    const home = store.getDrive()!;
    const other = await store.createDrive('Suppliers', { personal: false });
    const supplier = await store.newResource({
      parent: other.subject,
      isA: [],
      propVals: { [core.properties.name]: 'The mill' },
    });
    await supplier.save();
    store.setDrive(home);
    const website = await createWebsite(store, home, {
      version: 2,
      title: 'The bakery',
      files: {
        'index.html': `<!doctype html><html lang="en"><head><title>The bakery</title></head><body><h1>Flour from</h1><p data-resource="${supplier.subject}"><b data-field="Name"></b></p></body></html>`,
      },
    });

    return website.subject;
  });
  await openWebsite(page, site);
  const publish = page.getByRole('button', { name: 'Publish', exact: true });
  await expect(publish).toBeEnabled({ timeout: 30_000 });
  await publish.click();
  const question = page.getByRole('dialog');
  await expect(
    question.getByRole('heading', { name: 'This becomes public' }),
  ).toBeVisible();
  await expect(question.getByText('The mill')).toBeVisible();
  await question.getByRole('button', { name: 'Publish', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'Your website is online' }),
  ).toBeVisible({ timeout: 30_000 });
  const address = new URL(
    (await page
      .getByRole('dialog')
      .getByRole('link', { name: 'Open', exact: true })
      .getAttribute('href'))!,
  );
  const status = async () =>
    (
      await request.get(`http://127.0.0.1:${address.port}/`, {
        headers: { Host: address.host },
      })
    ).status();
  expect(await status()).toBe(200);

  await page.evaluate(async subject => {
    const store = window.store;
    await store.trash(subject, store.getDrive()!);
  }, site);
  await expect.poll(status, { timeout: 15_000 }).toBe(404);
});
