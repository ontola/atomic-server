import { managedDriveTest as test, expect } from './deployment-fixtures';
import { FRONTEND_URL, SERVER_URL, waitForSynced } from './test-utils';
import { mockManagedNode } from './managed-test-utils';

for (const unhosted of [true, false]) {
  test(`managed sync keeps server state honest (unhosted=${unhosted})`, async ({
    page,
    browserDiagnostics,
  }) => {
    await page.route('**/api/me', route =>
      route.fulfill({ json: { email: 'sync-test@example.com' } }),
    );
    await page.route('**/api/sync-enrollments', route =>
      route.fulfill({ json: [] }),
    );
    await page.route('**/api/recovery-secret', route =>
      route.fulfill({ status: 204 }),
    );

    const attachment = unhosted
      ? null
      : await page.evaluate(async () => {
          const store = window.store;
          const [subject] = await store.uploadFiles(
            [
              new File(['Keep these attachment bytes'], 'migration.txt', {
                type: 'text/plain',
              }),
            ],
            store.getDrive()!,
          );

          return subject;
        });

    if (unhosted) {
      const drive = await page.evaluate(() => window.store.getDrive());
      const enrollment = {
        id: 'vault-test',
        drive_subject: drive,
        drive_pseudonym: 'vault-test',
        status: 'active',
        used_bytes: 453000,
        quota_bytes: 5000000000,
        last_backup_at: Date.now(),
      };
      await page.route('**/api/cloud-vault/drives', route =>
        route.fulfill({ json: [enrollment] }),
      );
      await page.route('**/api/cloud-vault/vault-test/state', route =>
        route.fulfill({
          json: {
            enrollment,
            lanes: {},
            checkpoints: [],
            pending_uploads: 0,
            confirmed_objects: 59,
          },
        }),
      );
      await waitForSynced(page);
      await page.evaluate(() =>
        window.store.makeDriveLocal(window.store.getDrive()!),
      );
    }

    if (!unhosted) {
      // This case checks the expired Vault-session message independently of
      // the account identity returned by /me.
      await page.route('**/api/cloud-vault/drives', route => {
        browserDiagnostics.expect(
          'error',
          /^Failed to load resource:.*401 \(Unauthorized\)/,
          'This request deliberately returns an expired Vault session.',
          1,
          /\/api\/cloud-vault\/drives$/,
        );

        return route.fulfill({ status: 401 });
      });
    }

    const writes: string[] = [];
    let switched = false;
    page.on('request', request => {
      if (switched && new URL(request.url()).pathname === '/commit')
        writes.push('HTTP commit');
    });
    page.on('websocket', socket =>
      socket.on('framesent', ({ payload }) => {
        if (
          switched &&
          Buffer.isBuffer(payload) &&
          [0x13, 0x33].includes(payload[0])
        )
          writes.push('WebSocket mutation');
      }),
    );

    await page.goto(`${FRONTEND_URL}/app/settings?section=sync`);
    await expect(
      page.getByText('Sync & devices', { exact: true }),
    ).toBeVisible();
    // Connect a device always renders; its "show this device" half is gated.
    await expect(page.getByTestId('connect-device')).toBeVisible();
    await expect(
      page.getByText('Show this device', { exact: true }),
    ).toHaveCount(0);

    if (unhosted) {
      await expect(
        page.locator('[data-testid="vault-panel"][data-vault-state="on"]'),
      ).toBeVisible();
      await expect(
        page.getByRole('button', { name: 'Switch', exact: true }),
      ).toHaveCount(0);
    } else {
      // The provider card (vault, plan, account session) leads Sync &
      // devices.
      await page.goto(`${FRONTEND_URL}/app/settings?section=sync`);
      await expect(
        page.getByText(
          'Your account session has ended. Sign in again to resume backup.',
          { exact: true },
        ),
      ).toBeVisible();
      await expect(
        page.getByText('Invalid hook call.', { exact: false }),
      ).toHaveCount(0);

      await page.waitForFunction(() => {
        const status = window.store.getSyncStatus();

        return !status.syncInProgress && !status.pendingDirtyCount;
      });

      // A failed local read must keep the existing connection and routing.
      const refused = await page.evaluate(async () => {
        const store = window.store;
        const db = store.getClientDb()!;
        const read = db.getResourceWithSnapshot;
        db.getResourceWithSnapshot = async () => ({
          jsonAd: null,
          snapshot: null,
        });

        try {
          await store.makeDriveLocal(store.getDrive()!);

          return {
            error: '',
            local: store.isUnhostedDrive(store.getDrive()!),
          };
        } catch (error) {
          return {
            error: String(error),
            local: store.isUnhostedDrive(store.getDrive()!),
          };
        } finally {
          db.getResourceWithSnapshot = read;
        }
      });
      expect(refused.error).toContain('could not download');
      expect(refused.local).toBe(false);

      await expect(
        page.getByRole('button', {
          name: 'Use browser sync only on this device',
          exact: true,
        }),
      ).toHaveCount(0);
      const workspaceSync = page.getByRole('checkbox', {
        name: 'Sync this drive with this server',
      });
      await expect(workspaceSync).toBeChecked();
      await workspaceSync.click();
      await page.waitForFunction(() =>
        window.store.isUnhostedDrive(window.store.getDrive()!),
      );
      await expect(workspaceSync).not.toBeChecked();
      switched = true;
      await page.evaluate(async () => {
        const store = window.store;
        const drive = await store.getResource(store.getDrive()!);
        await drive.set(
          'https://atomicdata.dev/properties/description',
          'Saved after switching to browser sync',
        );
        await drive.save();
        await store.getClientDb()!.flush();
      });
      await page.reload();
      await expect(
        page.getByText('Drive sync off', { exact: true }),
      ).toBeVisible();
      const persisted = await page.evaluate(async subject => {
        const store = window.store;
        const drive = await store.getResource(store.getDrive()!);
        const file = await store.getResource(subject!);
        const blob = file.get(
          'https://atomicdata.dev/properties/blob',
        ) as string;
        const hash = Uint8Array.from(
          blob.slice('did:ad:blob:'.length).match(/../g)!,
          part => parseInt(part, 16),
        );
        const bytes = await store.getClientDb()!.getBlob(hash);

        return {
          description: drive.get(
            'https://atomicdata.dev/properties/description',
          ),
          attachment: new TextDecoder().decode(bytes!),
        };
      }, attachment);
      expect(persisted).toEqual({
        description: 'Saved after switching to browser sync',
        attachment: 'Keep these attachment bytes',
      });
      expect(writes).toEqual([]);

      await workspaceSync.click();
      await page.waitForFunction(
        () => !window.store.isUnhostedDrive(window.store.getDrive()!),
      );
      await expect(workspaceSync).toBeChecked();
      await expect.poll(() => writes.length).toBeGreaterThan(0);
    }
  });
}

test('a drive the managed node does not host is shown as device-only, not as a server problem', async ({
  page,
}) => {
  await page.route('**/api/me', route =>
    route.fulfill({ json: { email: 'free@example.com' } }),
  );
  await page.route('**/api/sync-enrollments', route =>
    route.fulfill({ json: [] }),
  );
  await page.route('**/api/recovery-secret', route =>
    route.fulfill({ status: 204 }),
  );
  // The node says it does not admit this drive (what node1 answers for a
  // free account's non-personal drive).
  await page.route('**/drive-usage?*', route =>
    route.fulfill({
      json: {
        name: 'Dev drive',
        resourceCount: 3,
        blobBytes: 0,
        loroBytes: 0,
        enrolled: false,
      },
    }),
  );
  await mockManagedNode(page);

  await page.goto(`${FRONTEND_URL}/app/settings?section=sync`);
  // The page offers Cloud Server once, on the card of the provider's node.
  const upgrade = page.getByTestId('cloud-server-upgrade');
  await expect(page.locator('#sync-devices').locator(upgrade)).toBeVisible();
  await expect(upgrade).toHaveCount(1);
  await expect(
    page.getByRole('button', { name: 'Disconnect', exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('checkbox', { name: 'Sync this drive with this server' }),
  ).toHaveCount(0);
  await expect(
    page.getByText('This server does not have this drive'),
  ).toHaveCount(0);
  await expect(page.getByText('Not hosted here')).toHaveCount(0);
});

test('a drive copied to Cloud Server is copied once more before this device switches', async ({
  page,
  browserDiagnostics,
}) => {
  await page.route('**/api/me', route =>
    route.fulfill({ json: { email: 'copy-test@example.com' } }),
  );
  await page.route('**/api/billing/subscription?*', route =>
    route.fulfill({ json: { server_access: { quota_bytes: 5_000_000_000 } } }),
  );
  const drive = await page.evaluate(() => window.store.getDrive()!);
  const source = await page.evaluate(() => window.store.getServerUrl());
  // The same server under its other name, so switching to it works.
  const target = new URL(SERVER_URL);
  target.hostname = '127.0.0.1';
  // In CI the server runs on another machine, so nothing answers there: only
  // the switch itself is checked, not the connection after it.
  const nothingThere = 'Nothing listens on this name in CI.';
  const { host } = target;
  browserDiagnostics.expect(
    'error',
    /^Failed to load resource: net::ERR_CONNECTION_REFUSED$/,
    nothingThere,
    10,
    new RegExp(`^http://${host}/(?:server|drive-usage)(?:\\?|$)`),
    { optional: true },
  );
  browserDiagnostics.expect(
    'error',
    new RegExp(`^WebSocket connection to 'ws://${host}/ws' failed`),
    nothingThere,
    10,
    undefined,
    { optional: true },
  );
  browserDiagnostics.expect(
    'warning',
    /^\[WS\] Connection failed$/,
    nothingThere,
    10,
    undefined,
    { optional: true },
  );
  await page.route('**/api/sync-enrollments/challenge', route =>
    route.fulfill({
      json: {
        nonce: 'nonce',
        challenge: 'enroll',
        ...route.request().postDataJSON(),
      },
    }),
  );
  let enrollments = 0;
  await page.route('**/api/sync-enrollments', route => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: [] });
    enrollments++;

    return route.fulfill({
      json: { drive, node: null, http_origin: target.origin },
    });
  });

  const copies: Record<string, unknown>[] = [];
  let answer: Promise<{ status: number; json: object }> = Promise.resolve({
    status: 200,
    json: {},
  });
  await page.route('**/replicate-drive', async route => {
    copies.push(route.request().postDataJSON());
    await route.fulfill(await answer);
  });

  await page.goto(`${FRONTEND_URL}/app/settings?section=sync`);
  await page.getByRole('button', { name: 'Turn on Cloud Server' }).click();
  const use = page.getByRole('button', { name: 'Use Cloud Server' });
  await expect(use).toBeEnabled();
  expect(copies).toHaveLength(1);

  // The second copy fails: the app says why and stays where it was.
  let respond!: (value: { status: number; json: object }) => void;
  answer = new Promise(resolve => {
    respond = resolve;
  });
  browserDiagnostics.expect(
    'error',
    /^Failed to load resource:.*500/,
    'The second copy deliberately fails.',
    1,
    /\/replicate-drive$/,
  );
  browserDiagnostics.expect(
    'error',
    /The disk is full/,
    'The app logs the error it shows.',
  );
  await use.click();
  await expect(page.getByRole('button', { name: 'Switching…' })).toBeDisabled();
  respond({
    status: 500,
    json: {
      'https://atomicdata.dev/properties/description': 'The disk is full',
    },
  });
  await expect(page.getByText('The disk is full').first()).toBeVisible();
  await expect(use).toBeEnabled();
  expect(await page.evaluate(() => window.store.getServerUrl())).toBe(source);

  answer = Promise.resolve({ status: 200, json: {} });
  await use.click();
  await page.waitForFunction(
    origin => window.store.getServerUrl() === origin,
    target.origin,
  );
  expect(enrollments).toBe(1);
  expect(copies).toHaveLength(3);

  for (const copy of copies) {
    expect(copy).toMatchObject({
      drive,
      target: target.origin,
      auth: {
        'https://atomicdata.dev/properties/auth/requestedSubject': `replicate ${drive} to ${target.origin}`,
      },
    });
  }
});
