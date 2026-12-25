import type { Page, WebSocketRoute } from '@playwright/test';
import { test, expect } from './fixtures';
import {
  currentDriveTitle,
  devDrive,
  FRONTEND_URL,
  SERVER_URL,
  getDevDriveSecret,
  signInJourney,
  waitForServerConnected,
  waitForSynced,
} from './test-utils';

const NAME = 'https://atomicdata.dev/properties/name';
const FOLDER = 'https://atomicdata.dev/classes/Folder';

const activeAgent = (page: Page) =>
  page.evaluate(() => window.store?.getAgent()?.subject);

/** The switch loads the page again: wait for the store of the other account. */
async function expectAccount(page: Page, subject: string) {
  await expect
    .poll(() => activeAgent(page).catch(() => undefined), { timeout: 60_000 })
    .toBe(subject);
  await waitForServerConnected(page);
}

const openProfile = (page: Page) =>
  page.goto(`${FRONTEND_URL}/app/settings?section=profile`);

/** Where this browser keeps own AI skills: per agent, by its key. */
const skillKeys = (page: Page) =>
  page.evaluate(() =>
    Object.keys(localStorage).filter(k =>
      k.startsWith('atomic.ai.user-skills'),
    ),
  );

/** Make a drive with one folder in it, and make it the current one. */
async function makeDrive(page: Page, name: string, unhosted = false) {
  const made = await page.evaluate(
    async ([driveName, isUnhosted, nameProp, folderClass]) => {
      const store = window.store;
      const drive = await store.createDrive(driveName, {
        personal: false,
        unhosted: isUnhosted,
      });
      const folder = await store.newResource({
        parent: drive.subject,
        isA: folderClass,
        propVals: { [nameProp]: `Folder in ${driveName}` },
      });
      await folder.save();
      await store.getClientDb()?.flush();

      return { drive: drive.subject, folder: folder.subject };
    },
    [name, unhosted, NAME, FOLDER] as const,
  );
  await page.goto(
    `${FRONTEND_URL}/app/show?subject=${encodeURIComponent(made.drive)}`,
  );
  await expect(
    page.getByText(`Folder in ${name}`, { exact: true }).first(),
  ).toBeVisible({ timeout: 30_000 });
  await page
    .getByRole('button', { name: 'Set as current drive' })
    .click({ timeout: 30_000 });
  await expect(currentDriveTitle(page)).toHaveText(name);

  return made;
}

/** Cut the page off from the server, not from the app itself, which has to load
 * again at a switch. */
async function serverSwitch(page: Page) {
  let up = true;
  const sockets = new Set<WebSocketRoute>();
  await page.routeWebSocket(`${SERVER_URL.replace(/^http/, 'ws')}/ws`, ws => {
    if (!up) return void ws.close();
    sockets.add(ws);
    ws.connectToServer();
  });
  await page.route(`${SERVER_URL}/**`, route =>
    up ? route.fallback() : route.abort(),
  );

  return async (next: boolean) => {
    up = next;
    if (up) return;
    await Promise.all([...sockets].map(ws => ws.close()));
    sockets.clear();
    await page.waitForFunction(
      () => window.store.getSyncStatus().serverConnected === false,
    );
  };
}

/** What the account in use gets of another account's folder. */
const accessTo = (page: Page, folder: string) =>
  page.evaluate(
    async ([subject, nameProp]) => {
      const store = window.store;
      const resource = await store.getResource(subject);

      return {
        name: resource.get(nameProp),
        canWrite: (await resource.canWrite(store.getAgent()!.subject))[0],
      };
    },
    [folder, NAME] as const,
  );

/** Put an item in another account's folder; why the server refused it. */
async function intrude(page: Page, folder: string) {
  const item = await page.evaluate(
    async ([parent, nameProp, folderClass]) => {
      const made = await window.store.newResource({
        parent,
        isA: folderClass,
        propVals: { [nameProp]: 'Intruder' },
      });
      await made.save().catch(() => undefined);

      return made.subject;
    },
    [folder, NAME, FOLDER] as const,
  );
  const refusal = () =>
    page.evaluate(
      subject =>
        window.store.outbox.pending().find(e => e.subject === subject)
          ?.lastAttemptError,
      item,
    );
  await expect.poll(refusal, { timeout: 30_000 }).toContain('Unauthorized');
  // A refused edit stays queued, to be discarded by its author.
  await page.evaluate(subject => window.store.outbox.discard(subject), item);

  return item;
}

const nameOf = (page: Page, subject: string) =>
  page.evaluate(
    async ([wanted, nameProp]) =>
      (await window.store.getResource(wanted)).get(nameProp),
    [subject, NAME] as const,
  );

test(
  'two accounts on one device stay apart, and switch with one click',
  signInJourney,
  async ({ page, browser, browserDiagnostics }) => {
    test.slow();

    // The second account, made elsewhere.
    const elsewhere = await browser.newContext();
    const elsewherePage = await elsewhere.newPage();
    await devDrive(elsewherePage);
    const secretB = await getDevDriveSecret(elsewherePage);
    const agentB = (await activeAgent(elsewherePage))!;
    await elsewhere.close();

    const setServerUp = await serverSwitch(page);
    await devDrive(page);
    const agentA = (await activeAgent(page))!;
    // A skill from before these were per account: the next load gives it to A.
    await page.evaluate(() =>
      localStorage.setItem(
        'atomic.ai.user-skills',
        JSON.stringify([
          {
            meta: { id: 'a', name: 'skill-of-a', description: 'Made by A' },
            content: '',
            references: [],
          },
        ]),
      ),
    );
    const hostedA = await makeDrive(page, 'Hosted of A');
    const unhostedA = await makeDrive(page, 'Unhosted of A', true);
    await waitForSynced(page);

    const [skillsOfA, ...others] = await skillKeys(page);
    expect(skillsOfA).toBe(
      `atomic.ai.user-skills:${agentA.split(':').at(-1)!.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`,
    );
    expect(others).toEqual([]);

    // Add B: the sign-in screen, not a hand-over of A's work.
    await openProfile(page);
    await page.locator('[data-test="add-account"]').click();
    await expect(page.getByLabel('Agent secret')).toBeVisible({
      timeout: 60_000,
    });
    expect(await activeAgent(page)).toBeUndefined();
    await expect(page.locator('[data-test="kept-account"]')).toHaveCount(1);
    await page.getByLabel('Agent secret').fill(secretB);
    await expectAccount(page, agentB);
    await expect(page.getByTestId('bring-along')).toHaveCount(0);

    // B sees nothing of A.
    expect(await skillKeys(page)).toEqual([skillsOfA]);
    for (const { folder } of [hostedA, unhostedA])
      expect(await accessTo(page, folder)).toEqual({
        name: undefined,
        canWrite: false,
      });

    browserDiagnostics.expect(
      'warning',
      /^\[Outbox\] drain failed for subject: .* Unauthorized/,
      'The second account may not write in the first one’s folder.',
      10,
      undefined,
      { optional: true },
    );
    browserDiagnostics.expect(
      'error',
      /^SaveQueuedError|^Failed to load resource: net::ERR_FAILED/,
      'Writes that are refused, or made while the server is away, stay queued.',
      10,
      undefined,
      { optional: true },
    );
    browserDiagnostics.expect(
      'warning',
      /^\[WS\] (close|Connection failed)/,
      'The test cuts the server connection.',
      10,
      undefined,
      { optional: true },
    );
    const intruder = await intrude(page, hostedA.folder);

    const hostedB = await makeDrive(page, 'Hosted of B');
    await expect(page.getByText('Hosted of A')).toHaveCount(0);

    // An edit of B that the server does not have yet at the switch.
    await setServerUp(false);
    await page.evaluate(
      async ([folder, nameProp]) => {
        const resource = await window.store.getResource(folder);
        await resource.set(nameProp, 'Edited by B');
        void resource.save().catch(() => undefined);
      },
      [hostedB.folder, NAME] as const,
    );

    // Switch from the sidebar. A is back where it was: its unhosted drive.
    await page.getByTestId('sidebar-more-button').click();
    const loaded = page.waitForEvent('load', { timeout: 60_000 });
    await page.getByText(/^Switch to /).click();
    await loaded;
    await setServerUp(true);
    await expectAccount(page, agentA);
    await expect(currentDriveTitle(page)).toHaveText('Unhosted of A');
    await expect(
      page.getByText('Folder in Unhosted of A', { exact: true }).first(),
    ).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText('Hosted of B')).toHaveCount(0);

    await page.reload();
    await expectAccount(page, agentA);
    expect(await nameOf(page, hostedA.folder)).toBe('Folder in Hosted of A');

    for (const subject of [hostedB.folder, intruder])
      expect(await nameOf(page, subject)).toBeUndefined();

    // And back, from the settings: B's edit is there, and the server takes it,
    // which it would only from B.
    await openProfile(page);
    await page
      .locator('[data-test="kept-account"]')
      .getByRole('button')
      .first()
      .click();
    await expectAccount(page, agentB);
    await waitForSynced(page);
    expect(await nameOf(page, hostedB.folder)).toBe('Edited by B');

    // Removing A leaves nothing to switch to.
    await openProfile(page);
    await page
      .locator('[data-test="kept-account"]')
      .getByRole('button')
      .last()
      .click();
    await page.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(page.locator('[data-test="kept-account"]')).toHaveCount(0);
    await page.reload();
    await expectAccount(page, agentB);
    await expect(page.locator('[data-test="add-account"]')).toBeVisible();
    await expect(page.locator('[data-test="kept-account"]')).toHaveCount(0);
  },
);
