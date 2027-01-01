import { test, expect } from './fixtures';
import { before, FRONTEND_URL } from './test-utils';

test('account drives appear without local pointers and removals reconcile after reconnect', async ({
  page,
  context,
  browserDiagnostics,
}) => {
  browserDiagnostics.expect(
    'error',
    /^Failed to load resource: net::ERR_FAILED$/,
    'This test cuts the page off from the account service.',
    50,
    undefined,
    { optional: true },
  );
  // A backup that is due in that time fails too, and is tried again later.
  browserDiagnostics.expect(
    'warning',
    /^\[cloud-vault\] backup failed TypeError: Failed to fetch/,
    'This test cuts the page off from the account service.',
    5,
    undefined,
    { optional: true },
  );
  await before({ page });
  const agent = await page.evaluate(() => window.store.getAgent()!.subject);
  const local = await page.evaluate(() => window.store.getDrive()!);
  const remote = 'did:ad:catalog-remote';
  let removed = false;
  let offline = false;
  const told: unknown[] = [];
  let published: { drive_subject: string }[] = [];
  await context.route('http://localhost:3037/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (offline) return route.abort();
    let json: unknown = [];

    if (path === '/api/drives/remove') {
      told.push(route.request().postDataJSON());
      removed = true;
    }

    if (path === '/api/me') json = { email: 'catalog@example.com' };
    if (path === '/api/recovery-secret')
      json = { agent_subject: agent, drive_subject: local, wrappers: [] };
    if (path === '/api/cloud-vault/eligibility') json = { can_enroll: false };

    if (path === '/api/drives/catalog') {
      published = route.request().postDataJSON();
      json = {
        drives: removed
          ? []
          : [{ drive_subject: remote, drive_name: 'Account-only project' }],
        removed: removed ? [remote] : [],
        removed_drives: removed ? [{ drive_subject: remote }] : [],
      };
    }

    await route.fulfill({
      json,
      headers: {
        'Access-Control-Allow-Origin': FRONTEND_URL,
        'Access-Control-Allow-Credentials': 'true',
      },
    });
  });
  await context.addInitScript(() => {
    (
      window as unknown as { __ATOMIC_MANAGED__: { portalUrl: string } }
    ).__ATOMIC_MANAGED__ = { portalUrl: 'http://localhost:3037' };
  });
  await page.goto(`${FRONTEND_URL}/app/settings?section=drive`);
  const list = page.getByTestId('my-drives');
  await expect(
    list.getByRole('radio', { name: 'Account-only project' }),
  ).toBeVisible();
  await expect
    .poll(() => published.some(e => e.drive_subject === local))
    .toBe(true);
  const row = list.getByRole('radio', { name: 'Account-only project' });
  const online = () =>
    page.evaluate(() => window.dispatchEvent(new Event('online')));
  removed = true;
  await online();
  await expect(row).toHaveCount(0);
  removed = false;
  await online();

  // Removed while the account cannot be reached: told later, also after a reload.
  await expect(row).toBeVisible();
  offline = true;
  await row.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Remove from my list' }).click();
  await expect(row).toHaveCount(0);
  await page.reload();
  await expect(list.getByRole('radio').first()).toBeVisible();
  await expect(row).toHaveCount(0);
  expect(told).toEqual([]);
  offline = false;
  await online();
  await expect
    .poll(() => told)
    .toEqual([{ drive_subject: remote, forget_only: true }]);
  await expect(row).toHaveCount(0);
});
