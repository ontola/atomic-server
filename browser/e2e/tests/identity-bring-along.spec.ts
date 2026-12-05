import { test, expect, type Page } from './fixtures';
import {
  clickGetStartedWhenReady,
  devDrive,
  editableTitle,
  FRONTEND_URL,
  waitForSynced,
  signInJourney,
} from './test-utils';
import { mockManagedNode } from './managed-test-utils';

/**
 * A guest (started with Get started) makes a workspace, then signs in with an email that already
 * has an identity. The account's identity wins, and the guest's workspace
 * comes along: still there, and editable, as the account.
 *
 * The control plane is mocked: `/api/me` answers as nobody while the guest
 * works and as the account once they sign in, and `/api/recovery-secret`
 * names the account's identity, which a devDrive in a second context made.
 */

const EMAIL = 'bring-along@example.com';

type Portal = { signedIn: boolean };

async function mockPortal(page: Page, accountAgent: string): Promise<Portal> {
  const portal: Portal = { signedIn: false };
  await page.addInitScript(portalUrl => {
    (
      window as unknown as Window & {
        __ATOMIC_MANAGED__: { portalUrl: string };
      }
    ).__ATOMIC_MANAGED__ = { portalUrl };
  }, new URL(FRONTEND_URL).origin);
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;

    if (path === '/api/me')
      // 204 means "no session" to the app, like the real 401.
      return portal.signedIn
        ? route.fulfill({ json: { email: EMAIL } })
        : route.fulfill({ status: 204 });

    if (path === '/api/recovery-secret' && portal.signedIn)
      return route.fulfill({
        json: { agent_subject: accountAgent, wrappers: [] },
      });

    return route.fulfill({ json: [] });
  });
  await mockManagedNode(page);

  return portal;
}

/** The existing account: an identity with a home, made in its own context. */
async function existingAccount(
  page: Page,
): Promise<{ secret: string; agent: string }> {
  const other = await page.context().browser()!.newContext();
  const otherPage = await other.newPage();
  const secret = await devDrive(otherPage);
  await other.close();

  return { secret, agent: JSON.parse(atob(secret)).subject };
}

/**
 * As the guest: Get started, which makes a real identity that stays on this
 * device, then a drive of its own that the guest owns.
 */
async function guestWorkspace(page: Page): Promise<string> {
  await page.goto(`${FRONTEND_URL}/app/welcome`);
  await clickGetStartedWhenReady(page);
  await expect(page).not.toHaveURL(/\/app\/welcome/, { timeout: 60_000 });
  await expect
    .poll(() => page.evaluate(() => !!window.store?.getAgent()), {
      timeout: 30_000,
    })
    .toBe(true);

  return page.evaluate(async () => {
    const store = window.store;
    const drive = await store.createDrive('Guest drive', {
      personal: false,
      localOnly: true,
    });
    store.setDrive(drive.subject);

    return drive.subject;
  });
}

/**
 * The reconcile gate has decided: it sends the guest to unlock the account.
 * Only from here is "no conflict dialog" a statement about the gate; right
 * after `goto` it held before the gate had read `/api/me`.
 */
async function reachUnlock(page: Page) {
  await expect(page).toHaveURL(/\/app\/welcome/, { timeout: 30_000 });
  await expect(page.getByLabel('Agent secret')).toBeVisible({
    timeout: 20_000,
  });
}

async function unlockAccount(page: Page, secret: string, agent: string) {
  await reachUnlock(page);
  await page.getByLabel('Agent secret').fill(secret);
  await expect(
    page.locator('[data-testid="account-menu-trigger"][data-signed-in="true"]'),
  ).toBeVisible({ timeout: 30_000 });
  await expect
    .poll(() => page.evaluate(() => window.store.getAgent()?.subject), {
      timeout: 30_000,
    })
    .toBe(agent);
}

/**
 * The drive is back, listed for the account, opens, and the account can
 * rename it through the UI. The listing and the rights are read from the
 * store (no single screen shows both); the rest is what a person sees.
 */
async function expectBroughtAlong(page: Page, drive: string, agent: string) {
  await expect
    .poll(
      () =>
        page.evaluate(
          async ([subject, account]) => {
            const store = window.store;
            const resource = await store.getResource(subject);
            const home = await store.getAgent()!.privateDriveSubject();
            const listed = (await store.getResource(home)).getSubjects(
              'https://atomicdata.dev/properties/drives',
            );

            return {
              loads: !resource.error,
              writable: (await resource.canWrite(account))[0],
              listed: listed.includes(subject),
            };
          },
          [drive, agent] as const,
        ),
      { timeout: 30_000 },
    )
    .toEqual({ loads: true, writable: true, listed: true });

  // Visible: the drive opens as the account, under its own name.
  await page.goto(
    `${FRONTEND_URL}/app/show?subject=${encodeURIComponent(drive)}`,
  );
  await expect(page.locator(`main[about="${drive}"]`).first()).toBeVisible({
    timeout: 30_000,
  });
  await expect(editableTitle(page)).toHaveText('Guest drive', {
    timeout: 30_000,
  });

  // An edit as the account saves, and is still there after a reload. Not
  // `setTitle`: that waits for a server commit, and this drive was made
  // local-only, so the edit is saved on this device.
  await editableTitle(page).click();
  await expect(editableTitle(page)).toHaveRole('textbox');
  await page.keyboard.press(
    process.platform === 'darwin' ? 'Meta+a' : 'Control+a',
  );
  await page.keyboard.type('Brought along');
  await page.keyboard.press('Enter');
  await expect(editableTitle(page)).toHaveText('Brought along');
  await waitForSynced(page);
  await page.reload();
  await expect(editableTitle(page)).toHaveText('Brought along', {
    timeout: 30_000,
  });
}

test(
  'a guest workspace comes along when signing in to an existing account',
  signInJourney,
  async ({ page }) => {
    // Two identity boots (the account's and the guest's) plus the unlock.
    test.slow();
    const account = await existingAccount(page);
    const portal = await mockPortal(page, account.agent);
    const drive = await guestWorkspace(page);

    portal.signedIn = true;
    const meAnswered = page.waitForResponse(
      r => new URL(r.url()).pathname === '/api/me',
    );
    await page.goto(
      `${FRONTEND_URL}/app/show?subject=${encodeURIComponent(drive)}`,
    );
    await meAnswered;
    await reachUnlock(page);
    // Nothing to choose: a guest's workspace goes with the account. Checked
    // once the gate has answered and moved on, not straight after `goto`.
    await expect(page.getByTestId('identity-conflict')).toHaveCount(0);
    await unlockAccount(page, account.secret, account.agent);
    await expect(page.getByTestId('identity-conflict')).toHaveCount(0);
    await expectBroughtAlong(page, drive, account.agent);
  },
);

test(
  'the conflict dialog brings the workspace along after a failed try',
  signInJourney,
  async ({ page }) => {
    test.slow();
    const account = await existingAccount(page);
    const portal = await mockPortal(page, account.agent);
    const drive = await guestWorkspace(page);
    const home = await page.evaluate(() =>
      window.store.getAgent()!.privateDriveSubject(),
    );

    // The guest's home cannot be read on the first, automatic try.
    await page.evaluate(subject => {
      const store = window.store as typeof window.store & {
        __failHome?: boolean;
      };
      const original = store.getResource.bind(store);
      store.__failHome = true;
      store.getResource = (async (s: string, ...rest: unknown[]) => {
        if (store.__failHome && s === subject)
          throw new Error('home unavailable');

        return (original as (...a: unknown[]) => unknown)(s, ...rest);
      }) as typeof store.getResource;
    }, home);

    portal.signedIn = true;
    // Client-side navigation, so the patched store stays.
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.evaluate(() => {
      window.history.pushState({}, '', '/app/settings');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    const dialog = page.getByTestId('identity-conflict');
    await expect(dialog).toBeVisible({ timeout: 30_000 });
    await expect(dialog.getByTestId('identity-conflict-switch')).toBeVisible();
    await expect(dialog.getByTestId('identity-conflict-keep')).toBeVisible();

    await page.evaluate(() => {
      (
        window.store as typeof window.store & { __failHome?: boolean }
      ).__failHome = false;
    });
    await dialog
      .getByRole('button', { name: 'Bring this workspace into my account' })
      .click();
    await unlockAccount(page, account.secret, account.agent);
    await expectBroughtAlong(page, drive, account.agent);
  },
);
