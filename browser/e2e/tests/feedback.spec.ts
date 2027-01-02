import { test, expect } from './fixtures';
import {
  before,
  clickAccountMenuItem,
  enableFakeSentry,
  openAccountMenu,
} from './test-utils';

// The SDK uses a fake project and intercepted transport: no real reports in CI.
test.beforeEach(async ({ page }) => enableFakeSentry(page));
test.beforeEach(before);

test('sidebar feedback retains a failed report and retries successfully', async ({
  page,
  browserDiagnostics,
}) => {
  browserDiagnostics.expect(
    'error',
    /^Failed to load resource: the server responded with a status of 500/,
    'The first feedback transport attempt is deliberately rejected to verify retry',
    1,
    /^https:\/\/example.com\/api\/123\/envelope\//,
  );
  let status = 500;
  const reports: string[] = [];
  await page.route('https://example.com/api/123/envelope/**', async route => {
    const body = route.request().postData() ?? '';
    // Sent as an ordinary event with a `feedback` tag. The SDK sends a session
    // update next to it, which is not the one to reject.
    const isReport = /"tags":\{[^}]*"feedback":/.test(body);
    if (isReport) reports.push(body);
    await route.fulfill({
      status: isReport ? status : 200,
      body: '{}',
      contentType: 'application/json',
      headers: { 'access-control-allow-origin': '*' },
    });
  });
  await clickAccountMenuItem(page, 'Feedback');
  const dialog = page.getByRole('dialog');
  const message = dialog.getByRole('textbox', {
    name: 'Feedback',
    exact: true,
  });
  const send = dialog.getByRole('button', {
    name: 'Send feedback',
    exact: true,
  });
  await expect(send).toBeDisabled();
  await message.fill('A synthetic feedback test');
  await send.click();
  const alert = dialog.getByRole('alert');
  await expect(alert).toContainText('could not be sent');
  await expect(
    alert.getByRole('link', { name: 'Email it to info@ontola.io' }),
  ).toHaveAttribute(
    'href',
    /^mailto:info@ontola\.io\?subject=Send%20feedback&body=A%20synthetic%20feedback%20test/,
  );
  await expect(message).toHaveValue('A synthetic feedback test');
  status = 200;
  await send.click();
  // A toast that is still open shows inside the dialog, also as a status.
  await expect(
    dialog.getByRole('status').filter({ hasText: 'has been received' }),
  ).toBeVisible();
  expect(reports).toHaveLength(2);
  expect(reports[1]).toContain('A synthetic feedback test');
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(dialog).not.toBeVisible();
});

test('feedback is not offered when this install cannot send it', async ({
  page,
}) => {
  await page.addInitScript(() => {
    (window as unknown as { __ATOMIC_SENTRY__: unknown }).__ATOMIC_SENTRY__ = {
      dsn: '',
    };
  });
  await page.reload();
  const menu = await openAccountMenu(page);
  // The menu is open and populated, so a missing item is not a slow render.
  await expect(menu.getByRole('menuitem', { name: /^About\b/ })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: /^Feedback\b/ })).toHaveCount(
    0,
  );
});
