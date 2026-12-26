import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, expect, type Page } from './fixtures';
import {
  before,
  FRONTEND_URL,
  SERVER_URL,
  nodeReachableServerUrl,
} from './test-utils';

/**
 * The Sync page's device-facing surface: the pairing code a user scans, and
 * the Connect a device section they add an always-on device with.
 *
 * `sync.spec.ts` covers data actually syncing. This file covers the parts a
 * user touches to *set that up*, which had no coverage at all — the pairing
 * code in particular is the one string a second device has to act on, and
 * nothing checked it was even well-formed.
 *
 * Paired-peer cards and taking a pairing code are gated on `isRunningInTauri()`
 * and cannot work in a browser run, so they are out of scope here; they need
 * a desktop harness. The browser answers a pasted code with a message instead.
 */

const PAIRING_CODE = /^atomic:node:[0-9a-f]{64}\?/i;

async function gotoSync(page: Page) {
  await page.goto(`${FRONTEND_URL}/app/settings?section=sync`);
  await expect(page.getByText('Sync & devices', { exact: true })).toBeVisible();
}

// The atomic.place provider card (account, recovery, plan, Cloud Vault, Cloud
// Server, AI credits) leads the Sync & devices section.
const gotoAccount = gotoSync;

test.describe('sync page devices', () => {
  test.beforeEach(before);

  test('an off-site account signs in through the regular sign-in dialog', async ({
    page,
    browserDiagnostics,
  }, testInfo) => {
    let linkRequests = 0;
    let approved = false;
    // A real loopback origin exercises CORS and lets Chromium deliver the
    // concurrent account metadata reads that follow device approval.
    const service = createServer((request, response) => {
      const path = request.url ?? '';
      response.setHeader(
        'access-control-allow-origin',
        new URL(FRONTEND_URL).origin,
      );
      response.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS');
      response.setHeader(
        'access-control-allow-headers',
        'content-type,authorization',
      );

      const answer = (status: number, body?: unknown) => {
        if (body !== undefined)
          response.setHeader('content-type', 'application/json');
        response.writeHead(status);
        response.end(body === undefined ? undefined : JSON.stringify(body));
      };

      if (request.method === 'OPTIONS' || path === '/api/recovery-secret')
        return answer(204);

      if (path === '/api/me') {
        return request.headers.authorization ===
          'Bearer sync-test-managed-token'
          ? answer(200, { email: 'linked@example.com' })
          : answer(401);
      }

      if (path === '/api/agent-link') return answer(200, null);

      if (path === '/api/auth/providers')
        return answer(200, { google: true, apple: false, github: false });

      if (path === '/api/device-link' && request.method === 'POST') {
        linkRequests++;

        return answer(200, {
          device_code: 'sync-test-device',
          user_code: 'ABCD-EFGH',
          expires_in: 600,
          interval: 1,
        });
      }

      if (path.startsWith('/api/device-link/'))
        return answer(
          200,
          approved
            ? { state: 'approved', token: 'sync-test-managed-token' }
            : { state: 'pending' },
        );
      answer(200, []);
    });
    await once(service.listen(0, '127.0.0.1'), 'listening');
    const { port } = service.address() as AddressInfo;
    const portal = 'http://127.0.0.1:' + port;
    page.once('close', () => {
      service.close();
      service.closeAllConnections();
    });
    browserDiagnostics.expect(
      'error',
      /^Failed to load resource: the server responded with a status of 401 \(Unauthorized\)$/,
      'The pilot account endpoint rejects the initial request before a device bearer exists.',
      1,
      new RegExp(portal.replaceAll('.', '\\.') + '/api/me$'),
    );
    await page.addInitScript(portalUrl => {
      Object.assign(window, { __ATOMIC_MANAGED__: { portalUrl } });
    }, portal);
    await gotoAccount(page);
    const provider = page.getByTestId('provider-card');
    await expect(provider.getByTestId('provider-account')).toContainText(
      'Not signed in',
    );
    await expect(page.locator(`a[href="${portal}/signin"]`)).toHaveCount(0);
    await provider
      .getByRole('button', { name: 'Sign in →', exact: true })
      .click();
    // The regular sign-in dialog, not a form inside the card.
    await expect(provider.getByTestId('link-provider-panel')).toHaveCount(0);
    const dialog = page.getByRole('dialog');
    await expect(
      dialog.getByRole('heading', { name: 'Sign in to atomic.place' }),
    ).toBeVisible();
    // A self-hosted browser origin cannot carry the account session from a
    // secret, so only the apps offer it.
    await expect(dialog.locator('[data-test="secret-sign-in"]')).toHaveCount(0);
    // Pairing and adding a server are there, but not in the way.
    await expect(dialog.getByTestId('connect-device')).toBeHidden();
    await dialog.getByText('Advanced', { exact: true }).click();
    await expect(dialog.getByTestId('connect-device')).toBeVisible();
    await dialog.getByText('Advanced', { exact: true }).click();
    const browserTab = page.context().waitForEvent('page');
    await dialog
      .getByRole('button', { name: `Sign in with 127.0.0.1:${port}` })
      .click();
    await (await browserTab).close();
    await expect(dialog.getByTestId('link-user-code')).toContainText(
      'ABCD-EFGH',
    );
    expect(linkRequests).toBe(1);
    await testInfo.attach('sync-account-desktop', {
      body: await page.screenshot({ fullPage: true }),
      contentType: 'image/png',
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(dialog.getByTestId('link-user-code')).toBeVisible();
    await testInfo.attach('sync-account-mobile', {
      body: await page.screenshot({ fullPage: true }),
      contentType: 'image/png',
    });
    approved = true;
    await expect(dialog).toBeHidden();
    await expect(provider.getByTestId('provider-account')).toContainText(
      'linked@example.com',
    );
    await expect(provider.getByTestId('provider-portal-link')).toHaveAttribute(
      'href',
      `${portal}/dashboard`,
    );
  });

  test('an unenrolled drive does not inherit another drive cloud status', async ({
    page,
  }) => {
    let managedInfoRequests = 0;
    let accountConnected = false;
    await page.route('**/server', async route => {
      const response = await route.fetch({
        url: nodeReachableServerUrl(route.request().url()),
      });
      const body = await response.json();
      managedInfoRequests += 1;
      await route.fulfill({
        json: {
          ...body,
          'https://atomicdata.dev/properties/server/managed': true,
          'https://atomicdata.dev/properties/server/portalUrl':
            'http://localhost:49237',
        },
      });
    });
    // The node holds nothing for this drive: a drive that finished syncing
    // with a managed node and has data there counts as hosted for everyone,
    // so any data here would make the Upgrade row race the real sync.
    await page.route('**/drive-usage?**', route =>
      route.fulfill({
        json: { resourceCount: 0, blobBytes: 0, loroBytes: 0 },
      }),
    );
    await page.route('**/api/**', route => {
      const path = new URL(route.request().url()).pathname;

      return path === '/api/me'
        ? accountConnected
          ? route.fulfill({ json: { email: 'sync-account@example.com' } })
          : route.fulfill({ status: 204 })
        : // An account without an identity: no backup and no link.
          path === '/api/recovery-secret'
          ? route.fulfill({ status: 204 })
          : route.fulfill({ json: path === '/api/agent-link' ? null : [] });
    });
    await gotoAccount(page);
    await expect.poll(() => managedInfoRequests).toBeGreaterThan(0);
    await page.evaluate(() => {
      window.store.finishDriveSync('did:ad:other-work-drive', 28, Date.now());
    });
    const cloud = page.getByTestId('cloud-server-row');
    await expect(cloud).toBeVisible();
    await expect(cloud).not.toContainText('In sync');
    await expect(cloud).not.toContainText('Synced');
    await expect(cloud).not.toContainText('Cloud Server is on');
    const recovery = page.getByTestId('recovery-row');
    await expect(recovery).toContainText('Sign in to your');
    await expect(recovery).not.toContainText('Not set up');
    await expect(page.locator('body')).not.toContainText('[i18n-404:');
    accountConnected = true;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    // Signed in, the account header names who; the recovery row only
    // returns when recovery needs you.
    await expect(page.getByTestId('provider-account')).toContainText(
      'sync-account@example.com',
    );
    // The node does not host the drive: its card in the list has the offer.
    await expect(page.getByTestId('cloud-server-upgrade')).toBeVisible();
    await expect(page.getByTestId('link-provider-panel')).not.toBeVisible();
  });

  test('the pairing code on screen is a routable envelope', async ({
    page,
  }) => {
    await gotoSync(page);

    // Rendered only once the server has reported a node identifier.
    const code = page.locator('code', { hasText: PAIRING_CODE });
    await expect(code).toBeVisible();

    const uri = (await code.textContent())?.trim() ?? '';
    const params = new URLSearchParams(uri.split('?')[1]);

    // The node is the URI subject. The query supplies its routing hints.
    expect(params.get('v')).toBe('1');
    expect(uri.split('?')[0]).toMatch(/^atomic:node:[0-9a-f]{64}$/i);
    expect(params.getAll('drives').length).toBeGreaterThan(0);
  });

  test('the code is safe to show — it carries no secret', async ({ page }) => {
    await gotoSync(page);

    const uri =
      (
        await page.locator('code', { hasText: PAIRING_CODE }).textContent()
      )?.trim() ?? '';

    // A pairing code is routing only. Anything key-shaped in here would mean
    // a printed or photographed code could hand over the account.
    expect(uri).not.toMatch(/secret|privateKey|private_key/i);
    // Only the documented fields; `drives` may repeat. `url` is an optional
    // LAN/WS fast-path hint — present when the server isn't localhost (e.g.
    // dagger's `atomic.localhost`), absent for a loopback server.
    const keys = new Set([...new URLSearchParams(uri.split('?')[1]).keys()]);
    expect([...keys].sort()).toEqual(
      keys.has('url') ? ['drives', 'url', 'v'] : ['drives', 'v'],
    );
  });

  test('copying the pairing code puts that exact code on the clipboard', async ({
    page,
    context,
  }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await gotoSync(page);

    const uri =
      (
        await page.locator('code', { hasText: PAIRING_CODE }).textContent()
      )?.trim() ?? '';

    await page.getByRole('button', { name: 'Copy', exact: true }).click();
    await expect(page.getByText('Pairing code copied.')).toBeVisible();

    const clipboard = await page.evaluate(() => navigator.clipboard.readText());
    expect(clipboard).toBe(uri);
  });

  test('adding a device requires an address before it will submit', async ({
    page,
  }) => {
    await gotoSync(page);

    // One section, always there: no button to reveal it first.
    await expect(page.getByTestId('connect-device')).toBeVisible();

    const address = page.getByPlaceholder('Server address');
    await expect(address).toBeVisible();

    const connect = page.getByRole('button', { name: 'Connect', exact: true });
    await expect(connect).toBeDisabled();

    await address.fill('example.test:9883');
    await expect(connect).toBeEnabled();

    // Clearing the box must not leave a half-added device behind.
    await address.fill('');
    await expect(connect).toBeDisabled();
    await expect(page.getByText('example.test:9883')).toHaveCount(0);
  });

  test('a pasted pairing code in a browser tab says where it can be entered', async ({
    page,
  }) => {
    await gotoSync(page);

    await page
      .getByPlaceholder('Server address')
      .fill(`atomic:node:${'a'.repeat(64)}?v=1`);
    await page.getByRole('button', { name: 'Connect', exact: true }).click();

    await expect(page.getByTestId('connect-device-message')).toContainText(
      'Open the Atomic app on that device',
    );
  });

  test('the devices section lists the server this drive syncs with', async ({
    page,
  }) => {
    await gotoSync(page);

    await expect(
      page.getByRole('heading', { name: 'Devices', exact: true }),
    ).toBeVisible();

    // The dev drive is created against whatever server the suite was pointed
    // at, so that connection is the one thing guaranteed to be listed. Derived
    // from SERVER_URL rather than hardcoded: the port is configurable (the
    // suite runs against 9885 when the app is, see the README), and a literal
    // 9883 here passes on the default and fails everywhere else for a reason
    // that names neither port.
    const host = new URL(SERVER_URL).host;
    await expect(page.getByText(host).first()).toBeVisible();
  });
});
