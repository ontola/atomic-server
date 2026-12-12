import { core, dataBrowser } from '@tomic/lib';
import { expect, test, type Page } from './fixtures';
import { before, FRONTEND_URL, openSubject, waitForSynced } from './test-utils';

test.beforeEach(before);

async function createFolder(page: Page) {
  const subject = await page.evaluate(
    async ({ folder, name }) => {
      const resource = await window.store.newResource({
        parent: window.store.getDrive(),
        isA: folder,
        propVals: { [name]: 'Design notes' },
      });
      await resource.save();

      return resource.subject;
    },
    { folder: dataBrowser.classes.folder, name: core.properties.name },
  );
  await waitForSynced(page);

  return subject;
}

for (const [view, heading] of [
  ['edit', 'Edit'],
  ['data', 'Data for'],
  ['history', 'History of'],
  ['share', 'Permissions for'],
]) {
  test(`opening an existing resource from /app/${view} keeps the requested view`, async ({
    page,
  }) => {
    const subject = await createFolder(page);
    await page.goto(`${FRONTEND_URL}/app/${view}`);
    const main = page.getByRole('main');
    const input = main.getByRole('textbox');
    await input.fill('   ');
    await expect(
      main.getByRole('button', { name: 'Open', exact: true }),
    ).toBeDisabled();
    const address =
      view === 'edit'
        ? `${FRONTEND_URL}/app/show?subject=${encodeURIComponent(subject)}`
        : subject;
    await input.fill(`  ${address}  `);
    await input.press('Enter');
    await expect(main).toHaveAttribute('about', subject);
    await expect(
      main.getByRole('heading', { level: 1, name: `${heading} Design notes` }),
    ).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/app/${view}\\?`));
    await main.getByRole('button', { name: 'Back to Design notes' }).click();
    await expect(page).toHaveURL(/\/app\/show\?/);
    await expect(main).toHaveAttribute('about', subject);
  });
}

test('permission changes keep focus and save on the selected folder', async ({
  page,
}) => {
  const subject = await createFolder(page);
  const url = `${FRONTEND_URL}/app/share?subject=${encodeURIComponent(subject)}`;
  await page.goto(url);
  const main = page.getByRole('main');
  const save = main.getByRole('button', { name: 'Save', exact: true });
  const read = main
    .getByRole('checkbox', { name: 'Read Public (anyone)' })
    .first();
  await expect(save).toBeDisabled();
  await read.press('Space');
  await expect(read).toBeChecked();
  await expect(read).toBeFocused();
  await expect(save).toBeEnabled();
  await save.click();
  await expect(page).toHaveURL(/\/app\/show\?/);
  await expect(main).toHaveAttribute('about', subject);
  await waitForSynced(page);
  await page.goto(url);
  await expect(read).toBeChecked();
  await expect(save).toBeDisabled();
});

test('data previews keep the latest format and report HTTP errors', async ({
  page,
}) => {
  const subject = await createFolder(page);
  await page.goto(
    `${FRONTEND_URL}/app/data?subject=${encodeURIComponent(subject)}`,
  );
  const main = page.getByRole('main');
  const code = main.locator('[data-code-text]');
  await main.getByRole('button', { name: 'JSON-AD' }).click();
  await expect(code).toContainText('Design notes');

  // Simulate a slow response that ignores cancellation.
  await page.evaluate(() => {
    const fetch = window.fetch.bind(window);

    window.fetch = async (input, init) => {
      if (String(input).includes('/resource?subject=')) {
        switch (new Headers(init?.headers).get('Accept')) {
          case 'application/json':
            return new Promise<Response>(resolve => {
              window.addEventListener(
                'finish-json',
                () => resolve(Response.json({ older: true })),
                { once: true },
              );
            });
          case 'application/ld+json':
            return Response.json({ latest: true });
          case 'text/turtle':
            return new Response('Error page', { status: 503 });
        }
      }

      return fetch(input, init);
    };
  });
  await main.getByRole('button', { name: 'JSON', exact: true }).click();
  await expect(main.getByRole('status')).toHaveText('Loading...');
  const latest = main.getByRole('button', { name: 'JSON-LD' });
  await latest.press('Enter');
  await expect(latest).toBeFocused();
  await expect(latest).toHaveAttribute('aria-pressed', 'true');
  await expect(code).toContainText('latest');
  await page.evaluate(() => window.dispatchEvent(new Event('finish-json')));
  await expect(code).toContainText('latest');
  await main.getByRole('button', { name: /Turtle/ }).click();
  await expect(main.getByRole('alert')).toContainText('503');
  await expect(code).toHaveCount(0);
});

test('a breadcrumb rename can be cancelled and app pages link back to the drive', async ({
  page,
}) => {
  const subject = await createFolder(page);
  await openSubject(page, subject);
  const bar = page.getByLabel('Breadcrumbs');
  const title = bar.getByTitle('Click to rename');
  await title.click();
  const input = bar.getByRole('textbox');
  await input.fill('Discard this');
  await input.press('Escape');
  await expect(title).toHaveText('Design notes');
  await title.press('Enter');
  await input.fill('Review notes');
  await input.press('Enter');
  await expect(title).toHaveText('Review notes');
  await waitForSynced(page);
  await page.getByTestId('sidebar-settings-button').click();
  await expect(page).toHaveURL(/\/app\/settings/);
  await expect(bar.getByTitle('Click to rename')).toHaveCount(0);
  const drive = await page.evaluate(() => window.store.getDrive()!);
  await bar.getByRole('link', { name: 'Dev drive' }).click();
  await expect(page.getByRole('main')).toHaveAttribute('about', drive);
});

test('a narrow standalone window keeps back and forward navigation', async ({
  page,
}) => {
  const subject = await createFolder(page);
  await page.addInitScript(() => {
    const match = window.matchMedia.bind(window);
    window.matchMedia = query =>
      match(query.includes('display-mode: standalone') ? 'all' : query);
  });
  await openSubject(page, subject);
  await page.getByTestId('sidebar-settings-button').click();
  await expect(page).toHaveURL(/\/app\/settings/);
  await page.setViewportSize({ width: 376, height: 770 });
  const bar = page.getByLabel('Breadcrumbs');
  await bar.getByRole('button', { name: 'Go back' }).click();
  await expect(page.getByRole('main')).toHaveAttribute('about', subject);
  expect(await bar.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(
    true,
  );
  await bar.getByRole('button', { name: 'Go forward' }).click();
  await expect(page).toHaveURL(/\/app\/settings/);
});
