import { test, expect } from './fixtures';
import {
  Agent,
  Store,
  core,
  dataBrowser,
  enableLoro,
  type Resource,
} from '@tomic/lib';
import type { Locator, Page } from '@playwright/test';
import {
  FRONTEND_URL,
  SEARCHBOX_PROPERTY_PLACEHOLDER,
  before,
  fillSearchBox,
  getDevDriveSecret,
  nodeReachableServerUrl,
  openSubject,
  topBarShareButton,
  useUnhostedDrive,
  waitForSearchIndex,
  waitForSynced,
} from './test-utils';

const { name: nameProp } = core.properties;

/**
 * A key made in the app for a script: what the dialog promises about it is
 * proven against the server, with the secret the person was shown.
 */
test.describe('access keys', () => {
  test.beforeEach(before);

  test('a "Read and add" key adds in one folder, until it is revoked', async ({
    page,
  }) => {
    test.slow();

    const drive = (await page.evaluate(() => window.store.getDrive()))!;
    const folder = await makeFolder(page, drive, 'Meterstanden');
    const existing = await makeFolder(page, folder, 'Januari');
    const other = await makeFolder(page, drive, 'Salarissen');
    await waitForSynced(page);
    await waitForSearchIndex(page, 'Meterstanden');

    await openAccountSettings(page);
    await byTest(page, 'create-key-open').click();
    const dialog = page.locator('dialog[open]').last();
    await expect(
      dialog.getByRole('radio', { name: 'Read only' }),
    ).toBeChecked();
    await dialog.getByLabel('Name', { exact: true }).fill('Meter script');
    const pick = await fillSearchBox(
      dialog,
      SEARCHBOX_PROPERTY_PLACEHOLDER,
      'Meterstanden',
    );
    await pick('Meterstanden');
    await dialog.getByRole('radio', { name: 'Read and add' }).check();
    await byTest(dialog, 'create-key-submit').click();

    const { secret, address, server } = await readKey(page);
    expect(address).toBe(folder);
    expect(server).toBeTruthy();
    // Not the person's own key.
    const own = Agent.fromSecret(await getDevDriveSecret(page), 'js');
    const key = Agent.fromSecret(secret, 'js');
    expect(key.subject).not.toBe(own.subject);
    // Making the key did not change who is signed in.
    expect(await page.evaluate(() => window.store.getAgent()?.subject)).toBe(
      own.subject,
    );

    // Closing without copying asks first.
    await byTest(page, 'create-key-done').click();
    await expect(page.getByText('Close without copying?')).toBeVisible();
    await page
      .locator('dialog[open]')
      .last()
      .getByRole('button', { name: 'Close', exact: true })
      .click();
    await expect(byTest(page, 'create-key-secret')).toHaveCount(0);

    const row = byTest(page, 'connected-apps');
    await expect(row).toContainText('Meter script', { timeout: 15_000 });

    let added = '';
    await asScript(secret, async store => {
      const readable = await read(store, folder);
      expect(readable.error).toBeUndefined();
      expect(readable.get(nameProp)).toBe('Meterstanden');

      added = await addChild(store, folder, 'Februari');

      expect(await tryRename(store, folder, 'Hacked')).toMatch(DENIED);
      expect(await tryRename(store, existing, 'Hacked')).toMatch(DENIED);
      expect((await read(store, other)).error).toBeTruthy();
      expect(await tryAdd(store, other)).toMatch(DENIED);
      // What it added itself it may change, as the dialog says.
      expect(await tryRename(store, added, 'Februari 2027')).toBe('');
    });

    expect(await serverName(page, folder)).toBe('Meterstanden');
    expect(await serverName(page, existing)).toBe('Januari');
    expect(await serverName(page, added)).toBe('Februari 2027');

    await openAccountSettings(page);
    await expect(row).toContainText('Meterstanden · can add', {
      timeout: 30_000,
    });
    // Its own addition is not something the person gave.
    await expect(row).not.toContainText('Februari');

    // Revoke also takes away what the key made itself, so wait until the
    // search that finds it can.
    await waitForGrantIndexed(page, key.subject!, added);
    await asScript(secret, async store => {
      // Loaded while the key still works: the refusal below is about the edit,
      // not about reading it first.
      const ownItem = await read(store, added);
      expect(ownItem.error).toBeUndefined();

      await byTest(row, 'connected-app-revoke').click();
      await expect(byTest(page, 'connected-apps-empty')).toBeVisible({
        timeout: 30_000,
      });

      await ownItem.set(nameProp, 'Still here');
      expect(await refusal(() => ownItem.save())).toMatch(/\/write right/);
      expect(await tryAdd(store, folder)).toMatch(DENIED);
      expect((await read(store, folder)).error).toBeTruthy();
    });
    expect(await serverName(page, added)).toBe('Februari 2027');
  });

  test('copies the whole key, from the share dialog of its place', async ({
    page,
    context,
  }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], {
      origin: new URL(FRONTEND_URL).origin,
    });
    const drive = (await page.evaluate(() => window.store.getDrive()))!;
    const folder = await makeFolder(page, drive, 'Rapporten');
    await waitForSynced(page);
    await openSubject(page, folder);

    await topBarShareButton(page).click();
    await byTest(page, 'create-key-open').click();
    const dialog = page.locator('dialog[open]').last();
    await dialog.getByLabel('Name', { exact: true }).fill('Report bot');
    await dialog.getByRole('radio', { name: 'Read and add' }).check();
    await byTest(dialog, 'create-key-submit').click();

    const { secret, address } = await readKey(page);
    expect(address).toBe(folder);
    await byTest(page, 'create-key-secret').getByRole('button').click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      secret,
    );

    // Copied, so closing does not ask.
    await byTest(page, 'create-key-done').click();
    await expect(byTest(page, 'create-key-secret')).toHaveCount(0);
    await expect(page.getByText('Close without copying?')).toBeHidden();
    // The key is listed with the people who have access.
    const role = page
      .locator('dialog[open]')
      .getByRole('combobox')
      .filter({ has: page.locator('option[value="append"]') });
    await expect(role).toHaveValue('append', { timeout: 15_000 });

    // Taking it away there takes away the right to add too.
    await role.selectOption('remove');
    await expect(role).toHaveCount(0);
    await waitForSynced(page);
    await asScript(secret, async store => {
      expect((await read(store, folder)).error).toBeTruthy();
      expect(await tryAdd(store, folder)).toMatch(DENIED);
    });
  });

  test('selects the key when the clipboard is blocked', async ({ page }) => {
    const drive = (await page.evaluate(() => window.store.getDrive()))!;
    await openSubject(page, drive);
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: () => Promise.reject(new Error('blocked')) },
      });
      document.execCommand = () => false;
    });

    await topBarShareButton(page).click();
    await byTest(page, 'create-key-open').click();
    const dialog = page.locator('dialog[open]').last();
    await dialog.getByLabel('Name', { exact: true }).fill('Blocked');
    await byTest(dialog, 'create-key-submit').click();

    const { secret } = await readKey(page);
    await byTest(page, 'create-key-secret').getByRole('button').click();
    await expect
      .poll(() => page.evaluate(() => getSelection()?.toString()))
      .toBe(secret);
    await byTest(page, 'create-key-done').click();
    await expect(page.getByText('Close without copying?')).toBeVisible();
  });

  test('says so when no server hosts the drive', async ({ page }) => {
    const drive = await useUnhostedDrive(page);
    await openSubject(page, drive);

    await topBarShareButton(page).click();
    await byTest(page, 'create-key-open').click();
    const dialog = page.locator('dialog[open]').last();
    await expect(byTest(dialog, 'create-key-no-server')).toBeVisible();
    await dialog.getByLabel('Name', { exact: true }).fill('Script');
    await expect(byTest(dialog, 'create-key-submit')).toBeDisabled();
  });
});

const DENIED = /unauthori[sz]ed|no \S*(write|append|read)|right|denied/i;

const byTest = (scope: Page | Locator, id: string) =>
  scope.locator(`[data-test="${id}"]`);

async function openAccountSettings(page: Page) {
  await page.goto(`${FRONTEND_URL}/app/settings?section=account`);
}

async function makeFolder(page: Page, parent: string, name: string) {
  return page.evaluate(
    async args => {
      const res = await window.store.newResource({
        parent: args.parent,
        isA: args.folderClass,
        propVals: { [args.nameProp]: args.name },
      });
      await res.save();
      window.store.notifyResourceManuallyCreated(res);

      return res.subject;
    },
    { parent, name, nameProp, folderClass: dataBrowser.classes.folder },
  );
}

/** What the last step shows, read the way a person would select it. */
async function readKey(page: Page) {
  const field = async (testId: string) =>
    (await byTest(page, testId).locator('pre').innerText()).trim();
  await expect(byTest(page, 'create-key-secret')).toBeVisible({
    timeout: 30_000,
  });

  return {
    secret: await field('create-key-secret'),
    address: await field('create-key-address'),
    server: await field('create-key-server'),
  };
}

/** A fresh store that knows nothing but the key, as a script has. */
async function asScript(secret: string, run: (store: Store) => Promise<void>) {
  await enableLoro();
  const store = new Store({
    serverUrl: nodeReachableServerUrl(
      process.env.SERVER_URL || 'http://localhost:9883',
    ),
    agent: Agent.fromSecret(secret, 'js'),
  });

  try {
    expect(await store.waitForServerConnected(15_000)).toBe(true);
    await run(store);
  } finally {
    store.getDefaultWebSocket()?.close();
  }
}

const read = (store: Store, subject: string): Promise<Resource> =>
  store.fetchResourceFromServer(subject, { noWebSocket: true });

async function addChild(store: Store, parent: string, name: string) {
  const child = await store.newResource({
    parent,
    isA: dataBrowser.classes.folder,
    propVals: { [nameProp]: name },
  });
  expect(await child.save()).toBe('persisted');

  return child.subject;
}

/** The server's refusal, or '' when it accepted. */
async function tryAdd(store: Store, parent: string): Promise<string> {
  return refusal(() => addChild(store, parent, 'Not allowed'));
}

async function tryRename(
  store: Store,
  subject: string,
  name: string,
): Promise<string> {
  return refusal(async () => {
    const resource = await read(store, subject);
    if (resource.error) throw resource.error;
    await resource.set(nameProp, name);
    expect(await resource.save()).toBe('persisted');
  });
}

async function refusal(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();

    return '';
  } catch (e) {
    return e instanceof Error ? e.message || e.name : String(e);
  }
}

/** The name as the server has it, read by the owner. */
async function serverName(page: Page, subject: string) {
  return page.evaluate(
    async args => {
      const res = await window.store.fetchResourceFromServer(args.subject, {
        noWebSocket: true,
      });

      return res.get(args.nameProp);
    },
    { subject, nameProp },
  );
}

async function waitForGrantIndexed(page: Page, agent: string, subject: string) {
  await expect
    .poll(
      () =>
        page.evaluate(
          args =>
            window.store.search('', {
              filters: { [args.write]: args.agent },
              limit: 100,
            }),
          { agent, write: core.properties.write },
        ),
      { timeout: 30_000 },
    )
    .toContain(subject);
}
