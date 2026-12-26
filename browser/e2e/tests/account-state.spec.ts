import { managedDriveTest as test, expect } from './deployment-fixtures';
import { FRONTEND_URL, signInJourney } from './test-utils';
import type { Page } from './fixtures';

const ADDRESS = 'sample@example.com';

/**
 * An app that knows its account but has no session, with an account service
 * that answers `/auth/agent` as each test says.
 */
async function openWithoutSession(page: Page) {
  const service = {
    // Neither yes nor no: what an unfinished check looks like.
    answer: { status: 200, json: {} } as { status: number; json?: unknown },
    asked: 0,
    session: false,
  };

  await page.route('**/api/me', route =>
    service.session
      ? route.fulfill({ json: { email: ADDRESS } })
      : route.fulfill({ status: 204 }),
  );
  await page.route('**/api/auth/providers', route =>
    route.fulfill({ json: { google: true, apple: false, github: false } }),
  );
  await page.route('**/api/auth/agent/challenge', route =>
    route.fulfill({ json: { nonce: 'n', challenge: 'c' } }),
  );
  await page.route('**/api/auth/agent?*', route => {
    service.asked++;
    if (service.answer.status === 204) service.session = true;

    return route.fulfill(service.answer);
  });
  await page.evaluate(
    owner_email =>
      localStorage.setItem(
        'atomic-managed-account-binding',
        JSON.stringify({
          owner_email,
          expected_agent_subject: window.store.getAgent()!.subject,
        }),
      ),
    ADDRESS,
  );
  await page.goto(`${FRONTEND_URL}/app/settings?section=sync`);

  return service;
}

const row = (page: Page) => page.getByTestId('account-menu-trigger');
const provider = (page: Page) => page.getByTestId('provider-account');

test.describe('account state', signInJourney, () => {
  test('a known account without a session says so everywhere, and signs in with the identity in use', async ({
    page,
  }) => {
    const service = await openWithoutSession(page);

    await expect(row(page)).toHaveAttribute('data-account', 'needs-sign-in');
    await expect(row(page)).toContainText('Sign in again');
    await expect(provider(page)).toContainText(ADDRESS);
    await expect(provider(page)).toContainText('Not signed in');

    const before = service.asked;
    service.answer = { status: 204 };
    await page.getByTestId('provider-signin').click();

    await expect(row(page)).toHaveAttribute('data-account', 'signed-in');
    await expect(provider(page)).not.toContainText('Not signed in');
    await expect(row(page)).not.toContainText('Sign in again');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(service.asked).toBe(before + 1);
  });

  test('an identity the account service does not know is not asked for its secret again', async ({
    page,
  }) => {
    const service = await openWithoutSession(page);
    service.answer = { status: 200, json: { signed_in: false } };
    await page.getByTestId('provider-signin').click();

    const dialog = page.getByRole('dialog');
    await expect(dialog.getByTestId('held-identity-unlinked')).toBeVisible();
    await expect(dialog.locator('[data-test="secret-sign-in"]')).toHaveCount(0);

    // Another secret and connecting a device wait behind Advanced.
    await expect(dialog.getByTestId('another-secret')).toBeHidden();
    await expect(dialog.getByTestId('connect-device')).toBeHidden();
    await dialog.getByText('Advanced', { exact: true }).click();
    await expect(dialog.getByTestId('another-secret')).toBeVisible();
    await expect(dialog.getByTestId('connect-device')).toBeVisible();
  });

  test('signing out asks first while the account has no backup of this identity', async ({
    page,
  }) => {
    const service = await openWithoutSession(page);
    service.session = true;
    await page.route('**/api/recovery-secret', route =>
      route.fulfill({ status: 204 }),
    );
    await page.goto(`${FRONTEND_URL}/app/settings?section=profile`);
    await expect(row(page)).toHaveAttribute('data-account', 'signed-in');
    await page.locator('[data-test="sign-out"]').click();

    const warning = page.getByTestId('guest-sign-out-warning');
    await expect(warning).toContainText('cannot find a backup of your secret');
    await page.getByRole('button', { name: 'Back up my secret first' }).click();
    await expect(warning).toBeHidden();
    await expect(page).toHaveURL(/section=account/);
    await expect(row(page)).toHaveAttribute('data-account', 'signed-in');

    // Leaving through the account service must not skip the question.
    await page.goto(`${FRONTEND_URL}/app/sign-out`);
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await expect(warning).toBeVisible();
    await page.locator('[data-test="sign-out-anyway"]').click();
    await expect
      .poll(() => page.evaluate(() => !!window.store.getAgent()))
      .toBe(false);
  });
});
