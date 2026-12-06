// The shared fixture, not `@playwright/test`: it turns on the browser
// diagnostics gate (console errors fail the test).
import { test, expect } from './fixtures';
import {
  before,
  clickAccountMenuItem,
  clickSignOut,
  getCurrentSubject,
  getDevDriveSecret,
  FRONTEND_URL,
  signInJourney,
} from './test-utils';

test.describe('open-locked-drive', signInJourney, () => {
  test('a drive opened signed out through the portal Open link lands on the sign-in step, and opens after signing in', async ({
    page,
    context,
  }) => {
    test.slow();
    await before({ page });
    const drive = await getCurrentSubject(page);
    const secret = await getDevDriveSecret(page);
    const driveTitle = await page
      .getByTestId('current-drive-title')
      .textContent();
    expect(driveTitle).toBeTruthy();

    page.on('dialog', dialog => dialog.accept());
    await clickAccountMenuItem(page, 'Profile');
    await clickSignOut(page);
    await expect(
      page.getByRole('button', { name: 'Get started' }),
    ).toBeVisible();

    // The portal's Open action carries the drive twice: as the subject and as
    // the explicit workspace selection. Consuming the latter used to undo the
    // redirect to the sign-in step, leaving the visitor on the error page.
    const popup = await context.newPage();
    await popup.goto(
      `${FRONTEND_URL}/app/show?subject=${encodeURIComponent(drive)}&drive=${encodeURIComponent(drive)}`,
    );

    await expect(popup).toHaveURL(/\/app\/welcome\?next=/, { timeout: 10_000 });

    // Past the redirect: signing in on that step opens the drive itself, not
    // a "not found" or "unauthorized" page (the shape of #2771).
    const field = popup.getByLabel('Agent secret');
    const signIn = popup.getByRole('button', { name: 'Sign in', exact: true });
    await expect(field.or(signIn).first()).toBeVisible({ timeout: 20_000 });
    if (!(await field.isVisible())) await signIn.click();
    await field.fill(secret);
    await expect(popup).not.toHaveURL(/\/app\/welcome/, { timeout: 30_000 });
    expect(new URL(popup.url()).searchParams.get('subject')).toBe(drive);
    await expect(popup.locator(`main[about="${drive}"]`).first()).toBeVisible({
      timeout: 30_000,
    });
    await expect(popup.getByTestId('current-drive-title')).toHaveText(
      driveTitle!,
      { timeout: 30_000 },
    );
    await expect(popup.getByText(/not found|unauthorized/i)).toHaveCount(0);
  });
});
