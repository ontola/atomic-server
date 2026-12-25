import {
  managedDriveTest,
  expect as managedExpect,
} from './deployment-fixtures';
import {
  enableFakeSentry,
  FRONTEND_URL,
  waitForClientDbReady,
  waitForClientDbFlush,
  waitForDriveSettled,
} from './test-utils';
import { mockManagedNode } from './managed-test-utils';

managedDriveTest(
  'an unenrolled home can create a local drive',
  async ({ page }) => {
    // The dev fixture creates a server-backed workspace. Give this device
    // a complete copy of its private home before simulating an unenrollment.
    await waitForClientDbReady(page);
    await waitForDriveSettled(page);
    await page.evaluate(async () => {
      const store = window.store;
      const home = await store.getAgent()!.privateDriveSubject();
      store.setDrive(home);
      await store.getDefaultWebSocket()!.resyncDrive(home);
    });
    await waitForDriveSettled(page);
    await waitForClientDbFlush(page, { required: true });
    await mockManagedNode(page);
    await page.route('**/api/me', route =>
      route.fulfill({ json: { email: 'template@example.com' } }),
    );
    await page.route('**/api/sync-enrollments', route =>
      route.fulfill({ json: [] }),
    );

    await page.goto(`${FRONTEND_URL}/app/new-drive`);
    await managedExpect(page).not.toHaveURL(/new-drive/, { timeout: 60000 });
    const result = await page.evaluate(async () => {
      const store = window.store;
      const home = await store.getAgent()!.privateDriveSubject();

      return {
        homeLocal: store.isUnhostedDrive(home),
        createdLocal: store.isUnhostedDrive(store.getDrive()!),
      };
    });
    managedExpect(result).toEqual({ homeLocal: true, createdLocal: true });
    await managedExpect(
      page.getByRole('button', { name: /^Report( this error)?$/ }),
    ).toHaveCount(0);
  },
);

managedDriveTest(
  'new drive errors can be reported with context',
  async ({ page }) => {
    // Report this error is offered only where it can be sent.
    await enableFakeSentry(page);
    await mockManagedNode(page);
    await page.route('**/api/me', route =>
      route.fulfill({ json: { email: 'template@example.com' } }),
    );
    await page.route('**/api/sync-enrollments', route =>
      route.fulfill({ json: { invalid: true } }),
    );

    await page.goto(`${FRONTEND_URL}/app/new-drive`);
    await page.getByRole('button', { name: 'Report this error' }).click();
    const dialog = page.getByRole('dialog');
    await managedExpect(
      dialog.getByRole('heading', { name: 'Report this error' }),
    ).toBeVisible();
    await managedExpect(
      dialog.getByRole('textbox', { name: 'Feedback' }),
    ).toHaveValue(/Invalid Cloud Server hosting response/);
  },
);
