import { test, expect } from '@playwright/test';
import { before, openSubject, waitForSynced } from './test-utils';
import { createBakery, openWebsite } from './website-fixture';
import {
  installWebsiteReadFailure,
  type WebsiteReadFailureControl,
} from './website-read-failure';

test('says in a line what is broken, keeps it offline, and shows it again when it is fixed', async ({
  page,
}) => {
  await before({ page });
  const { site: subject } = await createBakery(page);
  const change = (from: string, to: string) =>
    page.evaluate(
      async ([site, old, text]) => {
        const { updateWebsite } = window.atomicE2E.websiteModel;
        const store = window.store;
        await updateWebsite(
          store,
          store.getDrive()!,
          await store.getResource(site),
          config => ({
            ...config,
            files: {
              ...config.files,
              'index.html': config.files['index.html'].replace(old, text),
            },
          }),
        );
      },
      [subject, from, to],
    );
  await change('href="/about/"', 'href="/abuot/"');
  const site = await openWebsite(page, subject);
  const notice = page
    .getByRole('alert')
    .filter({ hasText: 'Something on this website does not work yet' });
  const publish = page.getByRole('button', { name: 'Publish', exact: true });

  await expect(notice).toBeVisible();
  await expect(notice.getByText('/abuot/')).toBeHidden();
  await notice.getByText('Details', { exact: true }).click();
  await expect(notice.getByText('/abuot/')).toBeVisible();
  await expect(publish).toBeDisabled();
  // The rest of the website is there all the same.
  await expect(site.locator('h1')).toHaveText('Fresh every morning');

  await change('href="/abuot/"', 'href="/about/"');
  await expect(notice).toHaveCount(0);
  await expect(publish).toBeEnabled();
});

test('a website is shown while it is being built, from the first page on', async ({
  page,
}) => {
  await before({ page });
  const subject = await page.evaluate(async () => {
    const { createWebsite } = window.atomicE2E.websiteModel;
    const store = window.store;
    const site = await createWebsite(store, store.getDrive()!, {
      version: 2,
      title: 'The bakery',
      files: {},
      buildingSince: Date.now(),
    });

    return site.subject;
  });
  await openSubject(page, subject);
  await expect(page.getByText('This website is being built.')).toBeVisible();

  const write = (files: Record<string, string>, buildingSince?: number) =>
    page.evaluate(
      async ([site, added, since]) => {
        const { updateWebsite } = window.atomicE2E.websiteModel;
        const store = window.store;
        await updateWebsite(
          store,
          store.getDrive()!,
          await store.getResource(site),
          config => ({
            ...config,
            files: { ...config.files, ...added },
            buildingSince: since,
          }),
        );
      },
      [subject, files, buildingSince] as const,
    );
  const site = page.frameLocator('iframe[title="Website preview"]');
  await write(
    { 'index.html': '<title>Bakery</title><h1>One</h1>' },
    Date.now(),
  );
  await expect(site.getByRole('heading', { name: 'One' })).toBeVisible();
  await expect(page.getByText('Being built', { exact: true })).toBeVisible();

  await write({ 'index.html': '<title>Bakery</title><h1>Two</h1>' });
  await expect(site.getByRole('heading', { name: 'Two' })).toBeVisible();
  await expect(page.getByText('Being built', { exact: true })).toHaveCount(0);

  // Whoever built it is gone.
  await write({}, Date.now() - 24 * 60 * 60 * 1000);
  await expect(
    page.getByRole('button', { name: 'Ask the assistant to finish it' }),
  ).toBeVisible();
});

test('hosting status failures are logged and clear after reconnecting', async ({
  page,
}) => {
  await before({ page });
  const errors: string[] = [];
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.route('**/website-hosting?*', route =>
    route.fulfill({ status: 503, body: 'Hosting temporarily unavailable' }),
  );
  const subject = await page.evaluate(async () => {
    const { createWebsite, starterWebsite } = window.atomicE2E.websiteModel;
    const store = window.store;

    return (
      await createWebsite(
        store,
        store.getDrive()!,
        starterWebsite('Hosting recovery'),
      )
    ).subject;
  });
  await page.goto(
    `${new URL(page.url()).origin}/app/show?subject=${encodeURIComponent(subject)}`,
  );
  await expect(
    page
      .getByRole('alert')
      .filter({ hasText: 'Whether this website is online' }),
  ).toBeVisible();
  await expect
    .poll(() =>
      errors.some(error =>
        error.includes('Could not load website hosting status:'),
      ),
    )
    .toBe(true);
  await page.unroute('**/website-hosting?*');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(
    page
      .getByRole('alert')
      .filter({ hasText: 'Whether this website is online' }),
  ).toHaveCount(0);
});

/**
 * What is broken above stays broken until someone changes it. This is not: a
 * read gives up after 10 s, which a loaded machine reaches, and one such read
 * once left the website unpublishable for as long as the tab stayed open,
 * because nothing asked again.
 */
test('a preview that failed on a slow read comes back without being asked', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await before({ page });
  await page
    .getByRole('button', { name: 'New Document', exact: true })
    .first()
    .click();
  await page.locator('#document-editor').fill('Sow spinach in September.');
  await waitForSynced(page);
  const documentSubject = new URL(page.url()).searchParams.get('subject')!;
  const site = await page.evaluate(async document => {
    const { createWebsite, starterWebsite } = window.atomicE2E.websiteModel;
    const store = window.store;
    const config = starterWebsite('Recovery bakery', document);

    return (await createWebsite(store, store.getDrive()!, config)).subject;
  }, documentSubject);

  // Fail ONE subject rather than every read, so the app still boots and this
  // test measures the website page rather than the whole client. The message is
  // the one the store itself raises, so a reader of a failing run recognises it.
  await page.addInitScript(installWebsiteReadFailure, documentSubject);

  const preview = await openWebsite(page, site);
  // Asserted first, so a patch that stopped biting fails this test instead of
  // passing it for nothing.
  await expect(
    page.getByText('Something on this website does not work yet'),
  ).toBeVisible({ timeout: 30_000 });
  // Release only after the failed preview has actually been observed. A fixed
  // time window can expire during app boot and never exercise recovery at all.
  const failures = await page.evaluate(() => {
    const control = (
      window as unknown as {
        __atomicWebsiteReadFailure: WebsiteReadFailureControl;
      }
    ).__atomicWebsiteReadFailure;
    control.release();

    return control.failures;
  });
  expect(failures).toBeGreaterThan(0);
  // Nobody asks for it: the page has to read again by itself.
  await expect(
    page.getByRole('button', { name: 'Publish', exact: true }),
  ).toBeEnabled({ timeout: 45_000 });
  await expect(preview.getByText('Sow spinach in September.')).toBeVisible({
    timeout: 30_000,
  });
});
