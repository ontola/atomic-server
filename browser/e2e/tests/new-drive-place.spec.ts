import { test, expect } from './fixtures';
import { configureManagedPortal } from './managed-test-utils';
import {
  before,
  FRONTEND_URL,
  currentDriveTitle,
  sideBarDriveSwitcher,
} from './test-utils';

test.describe('where a new drive lives', () => {
  test.beforeEach(before);

  const listsOpenDrive = () => {
    const store = window.store;
    const drive = store.getDrive()!;

    return store
      .getAgent()!
      .privateDriveSubject()
      .then(home => store.getResource(home))
      .then(home => ({
        unhosted: store.isUnhostedDrive(drive),
        route: store.routeOf(drive),
        listed: home
          .getSubjects('https://atomicdata.dev/properties/drives')
          .includes(drive),
      }));
  };

  test('the dialog puts a drive on this device, and remembers it', async ({
    page,
  }) => {
    const opened = await page.evaluate(() => window.store.getDrive());
    await sideBarDriveSwitcher(page).click();
    await page.getByTestId('menu-item-new-drive').click();

    const dialog = page.getByRole('dialog', { name: 'New drive' });
    const place = dialog.getByLabel('Keep this drive on');
    const server = await page.evaluate(
      () => new URL(window.store.getServerUrl()).host,
    );
    // The server that serves the app is the first choice.
    await expect(place.locator('option:checked')).toHaveText(server);
    await expect(dialog.getByRole('textbox')).toHaveCount(0);

    await place.selectOption({ label: 'This device' });
    await dialog.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(currentDriveTitle(page)).toHaveText('My drive', {
      timeout: 30_000,
    });
    await expect(page.getByLabel('Start this drive')).toBeVisible({
      timeout: 30_000,
    });
    await expect
      .poll(() => page.evaluate(() => window.store.getDrive()))
      .not.toBe(opened);
    expect(await page.evaluate(listsOpenDrive)).toEqual({
      unhosted: true,
      route: { at: 'local' },
      listed: true,
    });

    // The page asks the same, starting with the last choice.
    const previous = page.url();
    await page.goto(`${FRONTEND_URL}/app/new-drive`);
    const field = page.getByLabel('Keep this drive on');
    await expect(field.locator('option:checked')).toHaveText('This device');
    await field.selectOption({ label: server });
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(page).not.toHaveURL(/new-drive/, { timeout: 30_000 });
    await expect(currentDriveTitle(page)).toHaveText('My drive 2', {
      timeout: 30_000,
    });
    expect(await page.evaluate(listsOpenDrive)).toMatchObject({
      unhosted: false,
      route: { at: 'server' },
      listed: true,
    });

    // The drive took the page's place: back skips it.
    await page.goBack();
    await expect(page).toHaveURL(previous);
  });

  test('closing the dialog makes nothing', async ({ page }) => {
    const opened = await page.evaluate(() => window.store.getDrive());
    await sideBarDriveSwitcher(page).click();
    await page.getByTestId('menu-item-new-drive').click();
    const dialog = page.getByRole('dialog', { name: 'New drive' });
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    expect(await page.evaluate(() => window.store.getDrive())).toBe(opened);
  });

  test('opens at once while a server is slow to answer', async ({ page }) => {
    const opened = await page.evaluate(() => window.store.getDrive());
    const server = await page.evaluate(
      () => new URL(window.store.getServerUrl()).host,
    );
    // Answers only at the end, so the app gives up on it before that.
    let answer = () => {};
    const slow = new Promise<void>(resolve => (answer = resolve));
    await page.route(
      url => url.pathname === '/server',
      async route => {
        await slow;
        await route.continue();
      },
    );

    const open = async () => {
      await sideBarDriveSwitcher(page).click();
      await page.getByTestId('menu-item-new-drive').click();
    };

    const dialog = page.getByRole('dialog', { name: 'New drive' });
    const place = dialog.getByLabel('Keep this drive on');
    const create = dialog.getByRole('button', { name: 'Create', exact: true });

    await open();
    await expect(place).toHaveText('Looking for your servers…');
    await expect(place).toBeDisabled();
    await expect(create).toBeDisabled();

    // Closing it now makes nothing, also not once the servers are known.
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);

    await open();
    await expect(create).toBeDisabled();
    await expect(create).toBeEnabled();
    await expect(place.locator('option:checked')).toHaveText('This device');
    await expect(dialog).toContainText(`${server} does not answer right now.`);
    expect(await page.evaluate(() => window.store.getDrive())).toBe(opened);
    answer();
  });

  for (const signedIn of [true, false]) {
    test(`Cloud Server starts nothing by itself (signed in: ${signedIn})`, async ({
      page,
    }) => {
      const paidDrive = await page.evaluate(() => window.store.getDrive()!);
      const started: string[] = [];
      const askedPlanOf: (string | null)[] = [];
      await configureManagedPortal(page, FRONTEND_URL);
      await page.route('**/api/**', route => {
        const request = route.request();
        const url = new URL(request.url());
        const path = url.pathname.replace('/api', '');
        const drive = url.searchParams.get('drive');

        // Making a hosted copy, or starting to pay for one.
        if (
          request.method() !== 'GET' &&
          /^\/(sync-enrollments|billing)/.test(path)
        )
          started.push(`${request.method()} ${path}`);

        if (path === '/auth/providers')
          return route.fulfill({
            json: { cloud_server_price_from: '€12/month' },
          });
        if (path === '/me')
          return signedIn
            ? route.fulfill({ json: { email: 'new-drive@example.com' } })
            : route.fulfill({ status: 204 });

        if (path === '/billing/subscription') {
          askedPlanOf.push(drive);

          // The account pays for another drive. That is no consent for this one.
          return drive === paidDrive
            ? route.fulfill({
                json: { plan: 'server', status: 'active', source: 'stripe' },
              })
            : route.fulfill({ status: 204 });
        }

        // An account without an identity: no backup and no link.
        if (path === '/recovery-secret') return route.fulfill({ status: 204 });
        if (path === '/agent-link') return route.fulfill({ json: null });

        return route.fulfill({ json: [] });
      });
      await page.reload();
      await sideBarDriveSwitcher(page).click();
      await page.getByTestId('menu-item-new-drive').click();

      const dialog = page.getByRole('dialog', { name: 'New drive' });
      const place = dialog.getByLabel('Keep this drive on');
      await expect(place.locator('option').last()).toHaveText('Cloud Server');
      await expect(place).not.toHaveValue('cloud');
      await place.selectOption({ label: 'Cloud Server' });
      await expect(dialog).toContainText(
        'The drive stays on this device until you turn on Cloud Server, available from €12 per month.',
      );
      await dialog.getByRole('button', { name: 'Create', exact: true }).click();

      // The Sync page of the new drive, which is a normal drive on this device.
      await expect(page).toHaveURL(/section=sync&drive=/, { timeout: 30_000 });
      const row = page.getByTestId('cloud-server-row');
      await expect(row).toHaveAttribute('data-state', 'off');
      const drive = await page.evaluate(() => window.store.getDrive()!);
      expect(drive).not.toBe(paidDrive);
      expect(new URL(page.url()).searchParams.get('drive')).toBe(drive);
      expect(await page.evaluate(listsOpenDrive)).toEqual({
        unhosted: true,
        route: { at: 'local' },
        listed: true,
      });

      if (signedIn) {
        await expect.poll(() => askedPlanOf).toContain(drive);
        await expect(
          row.getByRole('button', { name: 'Upgrade to Cloud Server' }),
        ).toBeVisible();
      } else {
        await expect(row).toContainText('Sign in to');
      }

      // Also not after a later look, with every answer of the service in.
      await page.reload();
      await expect(row).toHaveAttribute('data-state', 'off');
      await page.waitForLoadState('networkidle');
      expect(started).toEqual([]);
      expect(page.context().pages()).toHaveLength(1);
    });
  }
});
