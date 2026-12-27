import { expect, test } from '@playwright/test';
import { before, waitForSynced } from './test-utils';
import {
  clickText,
  createBakery,
  openWebsite,
  startEditing,
  storedFile,
  typeOver,
} from './website-fixture';

const field = (
  page: import('@playwright/test').Page,
  subject: string,
  property: string,
) =>
  page.evaluate(
    async ([row, name]) => (await window.store.getResource(row)).get(name),
    [subject, property],
  );

test('click a text, a price or the document on the page and type', async ({
  page,
}) => {
  test.slow();
  await before({ page });
  const bakery = await createBakery(page);
  const site = await openWebsite(page, bakery.site);

  // The website itself goes to its pages; there is no list of them.
  await site.getByRole('link', { name: 'About' }).click();
  await expect(site.getByRole('heading', { name: 'About us' })).toBeVisible();
  await site.getByRole('link', { name: 'Home' }).click();
  await expect(site.locator('h1')).toHaveText('Fresh every morning');

  await startEditing(page);

  // Straight from one text to the next: both are kept. The numbers of the
  // texts shift when one becomes empty.
  await clickText(page, 'Fresh');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Delete');
  await clickText(page, 'Haarlem');
  await typeOver(page, 'Bread & cake');
  await page.keyboard.press('Enter');
  await expect
    .poll(() => storedFile(page, bakery.site, 'index.html'))
    .toMatch(
      /<h1> ?<em>every<\/em> morning<\/h1>\s*<p id="intro">Bread &amp; cake<\/p>/,
    );

  // Escape leaves everything as it was, and a link is a text here.
  await clickText(page, 'About');
  await typeOver(page, 'Contact');
  await expect(site.getByRole('link', { name: 'Contact' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(site.getByRole('link', { name: 'About' })).toBeVisible();

  // A number in the language of the page, with the page where it was.
  await page.mouse.wheel(0, 200);
  await expect
    .poll(() => site.locator('html').evaluate(html => html.scrollTop))
    .toBeGreaterThan(100);
  const scrolled = () => site.locator('html').evaluate(html => html.scrollTop);
  const position = await scrolled();
  await clickText(page, '4,5');
  await typeOver(page, '5,75');
  await page.keyboard.press('Enter');
  await expect.poll(() => field(page, bakery.row, bakery.price)).toBe(5.75);
  await expect(site.locator('dd')).toHaveText('5,75');
  expect(await scrolled()).toBe(position);

  // The document, with the editor it has elsewhere.
  await page
    .getByRole('button', { name: 'Change this document' })
    .press('Enter');
  const editor = page.getByLabel('Rich Text Editor', { exact: true });
  await expect(editor).toBeFocused();
  await page.keyboard.type('We bake since 1987.');
  await page.keyboard.press('Escape');
  await expect(editor).toHaveCount(0);

  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(site.locator('article')).toHaveText('We bake since 1987.');
  await waitForSynced(page);
  await page.reload();
  await expect(site.locator('article')).toHaveText('We bake since 1987.', {
    timeout: 30_000,
  });
  await expect(site.locator('#intro')).toHaveText('Bread & cake');
  await expect(site.locator('dd')).toHaveText('5,75');
});

test('what someone else changes meanwhile is never overwritten', async ({
  page,
}) => {
  await before({ page });
  const bakery = await createBakery(page);
  const site = await openWebsite(page, bakery.site);
  const change = (from: string, to: string) =>
    page.evaluate(
      async ([subject, old, text]) => {
        const { updateWebsite } = window.atomicE2E.websiteModel;
        const store = window.store;
        await updateWebsite(
          store,
          store.getDrive()!,
          await store.getResource(subject),
          config => ({
            ...config,
            files: {
              ...config.files,
              'index.html': config.files['index.html'].replace(old, text),
            },
          }),
        );
      },
      [bakery.site, from, to],
    );
  await startEditing(page);

  // Something new above it: the text is still found, and still being typed.
  await clickText(page, 'Haarlem');
  await typeOver(page, 'Bread from Leiden.');
  await change('<h1>', '<p>New!</p><h1>');
  await page.keyboard.type(' Yes');
  await page.keyboard.press('Enter');
  await expect(site.getByText('New!')).toBeVisible();
  await expect(site.locator('#intro')).toHaveText('Bread from Leiden. Yes');

  // The same text: what the other wrote stays, and the person hears of it.
  await clickText(page, 'Leiden');
  await typeOver(page, 'Mine');
  await change('Bread from Leiden. Yes', 'Written by the assistant');
  await page.keyboard.press('Enter');
  await expect(
    page.getByText('“Mine” is not saved: someone else changed this'),
  ).toBeVisible();
  await expect(site.locator('#intro')).toHaveText('Written by the assistant');
});
