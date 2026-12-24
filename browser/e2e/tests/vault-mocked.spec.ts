/**
 * Cloud Vault against an account service that lives in the test
 * (`vault-mock.ts`), so these run in every e2e run. The app, the sealing and
 * the storage on the device are real. `vault-backup-restore.spec.ts` does the
 * round trip against a real service, and skips without one.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { core, dataBrowser } from '@tomic/lib';
import { test, expect, type Page } from './fixtures';
import {
  FRONTEND_URL,
  devDrive,
  signIn,
  testFilePath,
  useUnhostedDrive,
  waitForClientDbFlush,
} from './test-utils';
import { mockManagedNode } from './managed-test-utils';
import type { DiagnosticCollector } from './diagnostic-collector';
import { MockVault } from './vault-mock';

const SYNC = `${FRONTEND_URL}/app/settings?section=sync`;
const summary = (page: Page) => page.getByTestId('vault-summary');
const sidebarNote = (page: Page) => page.getByTestId('sidebar-unhosted');

/** A page with a drive of its own that only Cloud Vault backs up. */
async function driveWithVault(page: Page, vault: MockVault) {
  const secret = await devDrive(page);
  const drive = await useUnhostedDrive(page);
  await vault.attach(page);
  await page.goto(SYNC);

  return { secret, drive };
}

const addDocument = (page: Page, drive: string, name: string) =>
  page.evaluate(
    async ([parent, title, isA, nameProp]) => {
      const doc = await window.store.newResource({
        parent,
        isA,
        propVals: { [nameProp]: title },
      });
      await doc.save();

      return doc.subject;
    },
    [
      drive,
      name,
      dataBrowser.classes.documentV2,
      core.properties.name,
    ] as const,
  );

/** The failures these tests cause themselves. */
function allowRefusals(diagnostics: Pick<DiagnosticCollector, 'expect'>) {
  for (const kind of ['warning', 'error'] as const) {
    diagnostics.expect(
      kind,
      /503|\[cloud-vault\] backup failed/,
      'the mocked service refuses',
      20,
      undefined,
      { optional: true },
    );
  }
}

async function backUpNow(page: Page) {
  await page.getByTestId('vault-backup-now').click();
  await expect(page.getByTestId('vault-backup-now')).toHaveText('Back up now', {
    timeout: 30_000,
  });
  await expect(page.getByTestId('vault-error')).toBeHidden();
}

test('says there is no backup until one went through, and keeps the last time after a failure', async ({
  page,
  browserDiagnostics,
}) => {
  allowRefusals(browserDiagnostics);
  const vault = new MockVault();
  vault.failing = 'put';
  await driveWithVault(page, vault);

  await expect(page.getByTestId('vault-failed')).toBeVisible({
    timeout: 30_000,
  });
  await expect(summary(page)).toContainText('Nothing backed up');
  await expect(sidebarNote(page)).toBeVisible();

  vault.failing = null;
  await backUpNow(page);
  await expect(summary(page)).toContainText('Backed up');
  await expect(sidebarNote(page)).toBeHidden();

  vault.failing = 'put';
  await page.evaluate(async nameProp => {
    const drive = await window.store.getResource(window.store.getDrive()!);
    await drive.set(nameProp, 'Renamed');
    await drive.save();
  }, core.properties.name);
  await page.getByTestId('vault-backup-now').click();
  await expect(page.getByTestId('vault-error')).toBeVisible({
    timeout: 30_000,
  });
  await expect(summary(page)).toContainText('Backed up');
});

test('restores a snapshot, also what was permanently deleted since', async ({
  page,
  browserDiagnostics,
}) => {
  allowRefusals(browserDiagnostics);
  const vault = new MockVault();
  vault.failing = 'enroll';
  const { drive } = await driveWithVault(page, vault);
  // Nobody turned it on by hand: say why it is not on.
  await expect(page.getByTestId('vault-failed')).toBeVisible({
    timeout: 30_000,
  });
  const kept = await addDocument(page, drive, 'Kept');
  const deleted = await addDocument(page, drive, 'Deleted');
  await waitForClientDbFlush(page, { required: true });
  // The first backup is the snapshot of this moment.
  vault.failing = null;
  await page.getByTestId('vault-enable').click();
  await expect(summary(page)).toContainText('Backed up', { timeout: 30_000 });
  expect(vault.stored(drive, 'checkpoint')).toHaveLength(1);

  await page.evaluate(
    async ([keep, gone, nameProp]) => {
      const doc = await window.store.getResource(keep);
      await doc.set(nameProp, 'Changed');
      await doc.save();
      await (await window.store.getResource(gone)).destroy();
    },
    [kept, deleted, core.properties.name] as const,
  );
  await backUpNow(page);

  await page.getByTestId('vault-more-options').click();
  await page.getByTestId('menu-item-vault-restore').click();
  // The app reloads itself once everything is back, and only then.
  const reloaded = page.waitForEvent('load', { timeout: 30_000 });
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Restore', exact: true })
    .click();
  await reloaded;
  await page.waitForFunction(() => !!window.store);
  await expect
    .poll(
      () =>
        page.evaluate(
          async ([a, b, nameProp]) =>
            Promise.all(
              [a, b].map(async s =>
                (await window.store.getResource(s)).get(nameProp),
              ),
            ),
          [kept, deleted, core.properties.name] as const,
        ),
      { timeout: 30_000 },
    )
    .toEqual(['Kept', 'Deleted']);
});

test('recovers the contents of a file this device never got', async ({
  page,
  browser,
  browserDiagnostics,
}) => {
  // Two cold starts, and a backup in between.
  test.setTimeout(120_000);
  browserDiagnostics.expect(
    'error',
    /404/,
    'no server holds this drive, so the node has no usage for it',
    5,
    /drive-usage/,
    { optional: true },
  );
  const vault = new MockVault();
  const { drive, secret } = await driveWithVault(page, vault);
  await expect(summary(page)).toContainText('Backed up', { timeout: 30_000 });

  // A second device of the same person restores the drive.
  const context = await browser.newContext();
  const other = await context.newPage();
  await other.goto(`${FRONTEND_URL}/app/welcome`);
  await signIn(other, secret);
  await vault.attach(other);
  // A hosted node, so the restored drive is known as one no server hosts.
  await mockManagedNode(other);
  await other.goto(
    `${FRONTEND_URL}/app/show?subject=${encodeURIComponent(drive)}`,
  );
  await other.getByTestId('vault-restore-now').click({ timeout: 45_000 });
  await expect(
    other.getByRole('heading', { name: 'On this device' }).first(),
  ).toBeVisible({ timeout: 45_000 });

  // The first adds a file. A pull brings the second its resource, not its
  // contents.
  await page.evaluate(async parent => {
    await window.store.uploadFiles(
      [new File(['contents of the file'], 'notes.txt', { type: 'text/plain' })],
      parent,
    );
  }, drive);
  await waitForClientDbFlush(page, { required: true });
  await backUpNow(page);
  expect(vault.stored(drive, 'blob')).toHaveLength(1);

  await other.goto(`${SYNC}&drive=${encodeURIComponent(drive)}`);
  await expect(other.getByTestId('vault-missing-files')).toContainText(
    'The contents of 1 file are missing on this device.',
    { timeout: 45_000 },
  );
  await other.getByTestId('vault-repair-files').click();
  await expect(other.getByTestId('vault-notice')).toHaveText(
    '1 file recovered.',
    { timeout: 30_000 },
  );
  await expect(other.getByTestId('vault-missing-files')).toBeHidden();
  await context.close();
});

/**
 * The Release of an installed plugin is on the drive's server, not in the
 * browser (#3017). The drive has no files, so the one stored file is the
 * plugin's package, which the browser had to fetch before it could seal it.
 */
test('a backup from the browser carries the plugins the drive pins', async ({
  page,
}) => {
  await devDrive(page);
  const drive = await page.evaluate(() => window.store.getDrive()!);
  const zip = readFileSync(testFilePath('view-plugin.zip'));
  const terms = 'https://atomicdata.dev/integrations/properties/';
  await page.route('**/integrations/catalog.json', route =>
    route.fulfill({
      json: [
        {
          [core.properties.isA]: [
            'https://atomicdata.dev/integrations/classes/PluginCatalogEntry',
          ],
          [core.properties.shortname]: 'view-plugin',
          [core.properties.name]: 'View plugin',
          [core.properties.description]: 'A view',
          [`${terms}enabled`]: true,
          [`${terms}experimental`]: false,
          [`${terms}version`]: '0.1.0',
          [`${terms}plugin-package`]:
            'packages/view-plugin/0.1.0/view-plugin.zip',
          [`${terms}plugin-package-integrity`]: `sha384-${createHash('sha384').update(zip).digest('base64')}`,
        },
      ],
    }),
  );
  await page.route('**/packages/view-plugin/0.1.0/view-plugin.zip', route =>
    route.fulfill({ body: zip, contentType: 'application/zip' }),
  );
  await page.goto(`${FRONTEND_URL}/app/apps`);
  await page.getByRole('button', { name: 'Install View plugin' }).click();
  await page
    .locator('dialog[open]')
    .getByRole('button', { name: 'Install' })
    .click();
  await expect(page.getByLabel('Status: active')).toBeVisible();

  const vault = new MockVault();
  await vault.attach(page);
  await page.goto(SYNC);
  await page
    .getByTestId('vault-enable')
    .or(page.getByTestId('vault-backup-now'))
    .click({ timeout: 30_000 });
  await expect(summary(page)).toContainText('Backed up', { timeout: 30_000 });

  await expect
    .poll(() => vault.stored(drive, 'blob').length, { timeout: 30_000 })
    .toBe(1);
});
