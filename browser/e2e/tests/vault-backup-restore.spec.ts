/**
 * Cloud Vault: the wipe-and-restore round trip.
 *
 * The promise the feature makes is narrow and testable — "lose the device, get
 * the workspace back, and we could never read it" — and every part of that
 * sentence has a way of being reported as done without being done. Things this
 * spec exists to catch, all of which have actually happened during the build:
 *
 *  - a backup that reports success while nothing reaches object storage;
 *  - a restore that reports success while silently dropping a device's lane;
 *  - a second backup that uploads nothing because the lane cursor advanced
 *    before the upload, so the delta was skipped;
 *  - a key envelope overwritten by a second enrolment, making every stored
 *    object undecryptable.
 *
 * So the assertions here deliberately look past the UI wherever the UI is the
 * thing under test: object counts come from the control plane's own state
 * rather than from prose, and the restore is done in a browser context that
 * never held the data.
 *
 * REQUIRES `browser/e2e/scripts/vault-stack.sh` — MinIO plus the atomic-saas
 * control plane on :3030. Without it every test here skips rather than fails,
 * because a normal e2e run has no reason to have a control plane up.
 */
import { test, expect, type Page } from './fixtures';
import { randomUUID } from 'node:crypto';
import { configureManagedPortal } from './managed-test-utils';
import {
  FRONTEND_URL,
  editableTitle,
  expectPkarrLookupMiss,
  newResource,
  sidebarResourceLink,
  timestamp,
  waitForSynced,
} from './test-utils';

const PORTAL_URL =
  process.env.ATOMIC_VAULT_PORTAL_URL ?? 'http://localhost:3030';

/**
 * A fresh account per test.
 *
 * `Date.now()` alone is not enough: two workers starting together land on the
 * same millisecond, both tests then drive the *same* account, and the second
 * sign-in invalidates the first's session. That failed as onboarding dumping
 * the page back on the welcome gate, which reads like an onboarding bug and
 * is not one.
 */
const uniqueEmail = () => `vault-${randomUUID()}@example.com`;

/**
 * The control plane answers `/api/me` with 401 when nobody is signed in, which
 * is all we need: any HTTP response means it is up. A connection refusal means
 * the stack was never started.
 */
async function portalIsUp(): Promise<boolean> {
  if (!PORTAL_URL) return false;

  try {
    const res = await fetch(`${PORTAL_URL}/api/me`);

    return res.status !== 0;
  } catch {
    return false;
  }
}

/**
 * Sign up and return the magic link.
 *
 * `ATOMIC_SAAS_DEV_MAGIC_LINKS=true` (which `vault-stack.sh` sets) makes the
 * control plane put the link in the response instead of an email, so no mail
 * server is involved. A production build ignores the flag entirely.
 */
async function signUpAndGetMagicLink(email: string): Promise<string> {
  const res = await fetch(`${PORTAL_URL}/api/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email }),
  });

  if (!res.ok) {
    throw new Error(`signup failed: ${res.status} ${await res.text()}`);
  }

  const body = (await res.json()) as { magic_link?: string; status?: string };

  if (!body.magic_link) {
    throw new Error(
      `no magic link in signup response (status "${body.status}") — is ATOMIC_SAAS_DEV_MAGIC_LINKS set?`,
    );
  }

  return body.magic_link;
}

async function openMagicLink(page: Page, email: string): Promise<void> {
  await configureManagedPortal(page, PORTAL_URL);
  await page.goto(await signUpAndGetMagicLink(email));
  // The portal waits for an explicit click before consuming a one-use link.
  await page.getByRole('button', { name: 'Sign in with this link' }).click();
}

/**
 * Walk first-run onboarding and return the generated recovery code.
 *
 * The code is the only way back in later: the agent keypair is created
 * non-extractable in a secure context, so a wiped device genuinely cannot
 * produce the agent secret from storage. Capturing it here is not a
 * convenience, it is the whole restore path.
 *
 * Also returns where onboarding landed — the drive's own URL. A returning
 * account's magic link goes to the portal dashboard rather than back into the
 * app, so a wiped device needs this to reach the drive at all.
 */
async function completeOnboarding(
  page: Page,
): Promise<{ recoveryCode: string; driveUrl: string }> {
  // Explicit wait rather than the 10s action timeout: this is the first paint
  // after the magic-link redirect, so it also pays for the WASM ClientDb boot,
  // which on a loaded machine takes longer than a click is allowed to wait.
  const profileStep = page.getByRole('button', {
    name: 'Save and continue',
    exact: true,
  });
  await profileStep.waitFor({ state: 'visible', timeout: 60_000 });
  await profileStep.click();

  await page
    .getByRole('button', { name: 'Generate my recovery code' })
    .click({ timeout: 30_000 });

  // Five groups of five, as `generateRecoveryCode` emits them. Matching the
  // shape rather than a container keeps this off the card's DOM structure.
  const code = await page
    .locator('text=/^[A-Z0-9]{5}(-[A-Z0-9]{5}){4}$/')
    .first()
    .innerText();

  // The confirm button stays disabled until the code has been copied — the
  // flow's own guard against a user skipping past the one thing they must keep.
  await page.getByRole('button', { name: 'Copy to clipboard' }).click();
  await page
    .getByRole('button', { name: "Yes, I've stored it safely" })
    .click();

  await expect(page).toHaveURL(/\/app\/show\?subject=/, { timeout: 30_000 });

  return { recoveryCode: code.trim(), driveUrl: page.url() };
}

/**
 * Rename the open resource and wait for it to stick locally.
 *
 * Not `test-utils`' `setTitle`: that one waits for a server commit, and a
 * drive created through the portal is local-first — the edit lands in the
 * ClientDb and there is no HTTP commit to wait for. Waiting for one times out
 * on a rename that in fact succeeded.
 *
 * The local store is also exactly what the vault backs up, so this is the
 * right level to assert at anyway.
 */
async function renameLocally(page: Page, title: string) {
  await editableTitle(page).click();
  await expect(editableTitle(page)).toHaveRole('textbox');
  // New resources pre-fill the title with their class name ("Folder"), so
  // typing without selecting first concatenates the two.
  await page.keyboard.press(
    process.platform === 'darwin' ? 'Meta+a' : 'Control+a',
  );
  await editableTitle(page).type(title);
  await page.keyboard.press('Enter');

  const sidebarEntry = sidebarResourceLink(page, title);
  await expect(sidebarEntry).toBeVisible({ timeout: 15_000 });

  // Then reload and check again. The sidebar alone only proves the in-memory
  // store has the rename, and what the vault exports is the ClientDb — so
  // surviving a reload is what establishes the precondition this test needs:
  // the edit is in the data the backup will actually pack.
  //
  // Not a workaround for a known product bug. An earlier version of this
  // comment claimed backups could race a debounced write; that could not be
  // reproduced (see "backups and pending writes" in
  // planning/CLOUD_VAULT_ARCHITECTURE.md) and the failure it was written for
  // turned out to be the restore-flush race, fixed in the worker.
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const subject = document
          .querySelector('main[about]')
          ?.getAttribute('about');
        if (!subject) return undefined;
        const db = window.store.getClientDb();
        const saved = await db?.getResource(subject);
        if (!saved) return undefined;
        await db?.flush();

        return JSON.parse(saved)['https://atomicdata.dev/properties/name'];
      }),
    )
    .toBe(title);
  await page.reload();
  await expect(sidebarEntry).toBeVisible({ timeout: 30_000 });
}

const vaultPanel = (page: Page) => page.getByTestId('vault-panel');

/**
 * Confirmed object count as the control plane reports it, not as prose.
 *
 * Returns -1 rather than throwing while the panel is mid-render, so the
 * `expect.poll` callers retry instead of failing on the first tick.
 */
async function confirmedObjects(page: Page): Promise<number> {
  try {
    const value = await page
      .getByTestId('vault-summary')
      .getAttribute('data-vault-objects', { timeout: 1000 });

    return Number(value ?? -1);
  } catch {
    return -1;
  }
}

async function openSync(page: Page) {
  await page.goto(`${FRONTEND_URL}/app/settings?section=sync`);
  // The panel renders nothing at all while the control plane has not answered
  // yet ("cannot say" is not "off"), so waiting on the heading would pass on a
  // page that never reached the portal.
  await expect(vaultPanel(page)).toBeVisible({ timeout: 30_000 });
}

test.describe('Cloud Vault backup and restore', () => {
  // Probed per test rather than once: `test.skip()` takes a synchronous
  // condition, and a stack that went down mid-run should skip the rest rather
  // than report failures that say nothing about the code.
  test.beforeEach(async () => {
    test.skip(
      !(await portalIsUp()),
      `no control plane on ${PORTAL_URL} — run browser/e2e/scripts/vault-stack.sh`,
    );
  });

  test('a second backup after an edit stores more than the first', async ({
    page,
  }) => {
    // Onboarding, enrolment, two backups and their round trips to S3.
    test.slow();

    const email = uniqueEmail();
    await openMagicLink(page, email);
    await completeOnboarding(page);

    await openSync(page);

    // Already on, without anybody asking for it: onboarding enrols a
    // portal-created drive in encrypted backup, and sync is the premium option
    // it no longer turns on. Asserted rather than assumed, because a silent
    // best-effort step that quietly stopped running is invisible otherwise.
    await expect(vaultPanel(page)).toHaveAttribute('data-vault-state', 'on', {
      timeout: 60_000,
    });

    // Enrolment backs up immediately on purpose, so a new account has
    // something restorable rather than an empty vault waiting on a tick it
    // cannot see. If that first upload silently did nothing, this is where it
    // shows.
    await expect
      .poll(() => confirmedObjects(page), { timeout: 60_000 })
      .toBeGreaterThan(0);

    const afterEnable = await confirmedObjects(page);

    // Make a real change, then back up again. The delta path is the one that
    // regressed before: the lane cursor was committed before the upload, so a
    // second pass believed it had already stored what it had not.
    const canary = `Vault canary ${timestamp()}`;
    await newResource('folder', page);
    await renameLocally(page, canary);

    await openSync(page);
    await page.getByTestId('vault-backup-now').click();

    await expect
      .poll(() => confirmedObjects(page), { timeout: 60_000 })
      .toBeGreaterThan(afterEnable);

    await expect(page.getByTestId('vault-error')).toBeHidden();
  });

  test('a device with no local data restores the workspace from the vault', async ({
    page,
    browser,
    browserDiagnostics,
  }) => {
    test.slow();

    const email = uniqueEmail();
    await openMagicLink(page, email);
    const { recoveryCode, driveUrl } = await completeOnboarding(page);

    // Keep the marker off the server so that only Vault can restore it.
    // Portal onboarding may already have created a local workspace.
    await waitForSynced(page);
    await page.evaluate(async () => {
      const store = window.store;
      const drive = store.getDrive();
      if (!drive) throw new Error('Onboarding did not select a drive');
      if (!store.isUnhostedDrive(drive)) await store.makeDriveLocal(drive);
      if (!store.isUnhostedDrive(drive))
        throw new Error('Drive is still hosted');
    });

    // Establish a snapshot that predates the marker. Signing in restores the
    // latest changes, whereas explicitly selecting this snapshot undoes them.
    await openSync(page);
    await expect
      .poll(() => confirmedObjects(page), { timeout: 60_000 })
      .toBeGreaterThan(0);
    const beforeEdit = await confirmedObjects(page);
    const canary = `Vault canary ${timestamp()}`;
    await newResource('folder', page);
    // The Rust test a_restore_keeps_edit_history checks both versions.
    await renameLocally(page, `${canary} draft`);
    await renameLocally(page, canary);
    const marker = await page.locator('main[about]').getAttribute('about');
    if (!marker) throw new Error('Missing local folder ID');

    await openSync(page);
    await expect(vaultPanel(page)).toHaveAttribute('data-vault-state', 'on', {
      timeout: 90_000,
    });
    // Wait for this upload to finish even if onboarding already uploaded a pack.
    const backupNow = page.getByTestId('vault-backup-now');
    await backupNow.click();
    await expect(backupNow).toBeEnabled({ timeout: 90_000 });
    await expect(page.getByTestId('vault-error')).toBeHidden();
    await expect
      .poll(() => confirmedObjects(page), { timeout: 90_000 })
      .toBeGreaterThan(beforeEdit);

    // A brand-new context, not a cleared one: no OPFS, no IndexedDB, no
    // cookies, no service worker. Clearing storage by hand keeps missing
    // something, and the one thing missed is exactly what would make a restore
    // pass without restoring.
    //
    // The node is reachable here on purpose — signing in needs it — which is
    // precisely why the canary had to be kept away from it above.
    const wiped = await browser.newContext();

    try {
      const fresh = await wiped.newPage();
      // This device has no published host to discover for the local drive.
      expectPkarrLookupMiss(browserDiagnostics);
      await fresh.route('https://dns.iroh.link/pkarr/**', route =>
        route.fulfill({ status: 404 }),
      );

      // A returning account lands on the portal dashboard rather than
      // onboarding, so reach the app the way the dashboard's own drive link
      // does. The app then asks how to sign in.
      await openMagicLink(fresh, email);
      // The portal exchanges the token before setting the session cookie.
      await fresh.waitForURL(url => !url.searchParams.has('token'));
      await fresh.goto(driveUrl);

      // The portal path: the account is known from the session cookie the
      // magic link just set, so the sign-in step shows the backup's own unlock
      // form and all it needs is the recovery code. Minting a second agent here
      // instead would leave the vault's key envelope unopenable — the objects
      // would still be stored and permanently unreadable, which is the worst
      // failure this feature has.
      await fresh
        .getByLabel('Recovery code or secret')
        .fill(recoveryCode, { timeout: 30_000 });
      await fresh.getByRole('button', { name: 'Continue' }).click();

      // Sign-in opens the original drive. Only Vault can supply the marker.
      await fresh.waitForURL(/\/app\/show\?subject=/, { timeout: 90_000 });
      const restored = sidebarResourceLink(fresh, canary);
      await expect(restored).toBeVisible({ timeout: 60_000 });
      await openSync(fresh);
      await expect(restored).toBeVisible({ timeout: 30_000 });
      expect(
        await fresh.evaluate(async subject => {
          const store = window.store;
          const drive = store.getDrive();
          const db = store.getClientDb();
          if (!drive || !db || !store.isUnhostedDrive(drive)) return false;

          return !!(await db.getResource(subject));
        }, marker),
      ).toBe(true);
      await expect(vaultPanel(fresh)).toHaveAttribute('data-vault-state', 'on');
      await expect(fresh.getByTestId('vault-error')).toBeHidden();

      // Select the oldest snapshot if the service has made several.
      // Rolling back must move the newer folder to Trash without deleting it.
      await expect(fresh.getByTestId('vault-backup-now')).toBeEnabled({
        timeout: 30_000,
      });
      await fresh.getByTestId('vault-more-options').click();
      await fresh.getByTestId('menu-item-vault-restore').click();
      const confirmation = fresh.getByRole('dialog').filter({
        has: fresh.getByTestId('vault-restore-warning'),
      });
      await expect(confirmation).toBeVisible();
      const snapshots = confirmation.getByRole('radio');
      if (await snapshots.count()) await snapshots.last().check();
      await Promise.all([
        fresh.waitForEvent('load', { timeout: 60_000 }),
        confirmation
          .getByRole('button', { name: 'Restore', exact: true })
          .click(),
      ]);
      await expect(vaultPanel(fresh)).toHaveAttribute(
        'data-vault-state',
        'on',
        {
          timeout: 60_000,
        },
      );
      await expect(fresh.getByTestId('vault-error')).toBeHidden();
      await expect(restored).toBeHidden();
      await expect
        .poll(() =>
          fresh.evaluate(async subject => {
            const db = window.store.getClientDb();
            const row = await db?.getResource(subject);
            if (!row) return false;
            const resource = JSON.parse(row);

            return !!resource['https://atomicdata.dev/properties/trashedFrom'];
          }, marker),
        )
        .toBe(true);
    } finally {
      await wiped.close();
    }
  });
});
