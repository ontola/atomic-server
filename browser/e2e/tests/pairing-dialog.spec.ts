import { test, expect, type Page } from './fixtures';
import { before, FRONTEND_URL, pretendToBeTheApp, smoke } from './test-utils';

/**
 * Taking someone else's pairing code — the paste path, and what the dialog
 * tells you when it works and when it doesn't.
 *
 * This surface is gated on `isRunningInTauri()`, because dialling a peer needs
 * a node and a browser tab is not one. So it never renders in a normal e2e run
 * and had no coverage at all. Faking the Tauri global is enough to reach it:
 * `isRunningInTauri()` only checks for `window.__TAURI_INTERNALS__`. The page
 * then also resolves its embedded server as `localhost:9883`, so
 * `pretendToBeTheApp` (test-utils) proxies that origin to `SERVER_URL` when they differ
 * (dagger CI). Nothing here calls `invoke`, so an empty stand-in object is
 * sufficient.
 *
 * `/iroh-sync` is intercepted rather than dialled for real: what is under test
 * is how the UI reports an outcome, and the endpoint itself is covered against
 * a real second node in `server/tests/it/iroh_pairing.rs`.
 *
 * The second block covers the other half of the same gate: the cards a device
 * shows for peers it has already paired with.
 */

const NODE = `did:ad:node:${'a'.repeat(64)}`;
const VALID_CODE = `atomic://pair?v=1&node=${NODE}&drives=*`;

/**
 * Stub the pairing request. Returns a counter so a test can assert the request
 * was never made — the difference between "rejected the code" and "asked the
 * node and was told no" — and the request bodies, so a test can assert what
 * the app asked its node to dial.
 *
 * These are UI tests: the node's answer is canned, so a green run here says
 * nothing about whether two devices actually pair. That is
 * `server/tests/it/iroh_pairing.rs` (two real servers).
 */
async function stubIrohSync(page: Page, body: unknown) {
  const calls: { count: number; requests: unknown[] } = {
    count: 0,
    requests: [],
  };

  await page.route('**/iroh-sync', async route => {
    calls.count++;
    calls.requests.push(route.request().postDataJSON());
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(body),
    });
  });

  return calls;
}

async function gotoSync(page: Page) {
  await page.goto(`${FRONTEND_URL}/app/settings?section=sync`);
  await expect(page.getByText('Sync & devices', { exact: true })).toBeVisible();
}

// Connect a device takes a pairing code or a server address in one box.
const codeInput = (page: Page) =>
  page.getByLabel(/^(Pairing code or server address|Server address)$/);

async function pasteCode(page: Page, code: string) {
  await codeInput(page).fill(code);
  await page
    .locator('form')
    .filter({ has: codeInput(page) })
    .getByRole('button', { name: 'Connect', exact: true })
    .click();
}

test.describe('pairing by pasting a code', () => {
  test.beforeEach(before);

  test('a code is taken on a device, and answered in a browser tab', async ({
    page,
  }) => {
    // Browser first: dialling needs a node, so a pasted code must not dial
    // anyone. The box stays, because it also takes a server address.
    const calls = await stubIrohSync(page, { count: 1, peerName: 'Tablet' });
    await gotoSync(page);
    await pasteCode(page, VALID_CODE);
    await expect(page.getByTestId('connect-device-message')).toContainText(
      'Open the Atomic app on that device',
    );
    expect(calls.count).toBe(0);

    await pretendToBeTheApp(page);
    await gotoSync(page);
    await expect(codeInput(page)).toBeVisible();
    await expect(
      page
        .locator('form')
        .filter({ has: codeInput(page) })
        .getByRole('button', { name: 'Connect', exact: true }),
    ).toBeVisible();
  });

  test('a malformed code is refused without dialling anyone', async ({
    page,
  }) => {
    await pretendToBeTheApp(page);
    const calls = await stubIrohSync(page, { count: 0 });
    await gotoSync(page);

    // Shaped like a pairing URI, so it reaches the flow, but the node id is
    // not 64 hex characters. Note that input which is not a URI at all is
    // dropped earlier still, by `PairingLinkHandler`, and reports nothing.
    await pasteCode(
      page,
      `atomic://pair?v=1&node=did:ad:node:tooshort&drives=*`,
    );

    await expect(
      page.getByRole('heading', { name: 'Pairing device' }),
    ).toBeVisible();
    await expect(page.getByText('Could not connect')).toBeVisible();
    // A message, not a blank failure — the user has to know what to fix.
    await expect(page.getByRole('alert')).not.toBeEmpty();

    expect(calls.count).toBe(0);
  });

  test('a refusal from the node is shown verbatim', async ({ page }) => {
    await pretendToBeTheApp(page);
    await stubIrohSync(page, { error: 'That device is offline' });
    await gotoSync(page);

    await pasteCode(page, VALID_CODE);

    await expect(page.getByRole('alert')).toHaveText('That device is offline');
    // Retrying is the obvious next move for a transient failure.
    await expect(
      page.getByRole('button', { name: 'Try again', exact: true }),
    ).toBeVisible();
  });

  test(
    'a successful pairing reports what synced, and with whom',
    smoke,
    async ({ page }) => {
      await pretendToBeTheApp(page);
      const calls = await stubIrohSync(page, {
        count: 3,
        peerName: 'Joep’s phone',
      });
      await gotoSync(page);

      await pasteCode(page, VALID_CODE);

      await expect(
        page.getByText('Synced 3 resources with Joep’s phone'),
      ).toBeVisible();
      expect(calls.count).toBe(1);
      // The node was asked to dial the pasted node, for the current drive.
      const drive = await page.evaluate(() => window.store.getDrive());
      expect(calls.requests[0]).toEqual({ nodeId: expect.any(String), drive });
      expect(
        (calls.requests[0] as { nodeId: string }).nodeId.replace(
          /^atomic:/,
          'did:ad:',
        ),
      ).toBe(NODE);
    },
  );

  test('the paired device is remembered for next time', async ({ page }) => {
    await pretendToBeTheApp(page);
    await stubIrohSync(page, { count: 1, peerName: 'Tablet' });
    await gotoSync(page);

    await pasteCode(page, VALID_CODE);
    await expect(page.getByText(/Synced 1 resource with Tablet/)).toBeVisible();

    // Recording the peer is what lets a later sync or auto-connect reach it
    // without the user finding the code again.
    const stored = await page.evaluate(() =>
      JSON.parse(localStorage.getItem('atomic-peers') ?? '[]'),
    );
    expect(stored).toContainEqual(
      expect.objectContaining({
        nodeId: NODE.replace('did:ad:', 'atomic:'),
        label: 'Tablet',
      }),
    );

    // And the person sees it: after a reload the device is listed as paired.
    await page.reload();
    await expect(
      page.getByText('Sync & devices', { exact: true }),
    ).toBeVisible();
    await expect(page.getByText('Tablet', { exact: true })).toBeVisible();
    await expect(page.getByText('Paired', { exact: true })).toBeVisible();
  });
});

test.describe('paired devices on the sync page', () => {
  test.beforeEach(before);

  /** Seed the peer list the app auto-dials from, before the page loads. */
  async function withStoredPeers(
    page: Page,
    peers: Array<{ nodeId: string; label: string }>,
  ) {
    await page.addInitScript(stored => {
      // Init scripts also run in frames without storage access (sandboxed
      // plugin iframes), where reading `localStorage` throws and the
      // diagnostics gate fails the test on it.
      try {
        localStorage.setItem('atomic-peers', JSON.stringify(stored));
      } catch {
        // Not the app's frame.
      }
    }, peers);
  }

  test('a paired device is listed with a way to forget it', async ({
    page,
  }) => {
    await pretendToBeTheApp(page);
    await withStoredPeers(page, [{ nodeId: NODE, label: 'Joep’s phone' }]);
    await gotoSync(page);

    await expect(page.getByText('Joep’s phone')).toBeVisible();
    await expect(page.getByText('Paired', { exact: true })).toBeVisible();
    // Unpairing has to be reachable from here: this list is what the device
    // auto-dials, so there is nowhere else to remove an entry from.
    await expect(
      page.getByRole('button', { name: 'Remove', exact: true }),
    ).toBeVisible();
  });

  test('a stored entry with a malformed node id is not shown', async ({
    page,
  }) => {
    await pretendToBeTheApp(page);
    await withStoredPeers(page, [
      { nodeId: NODE, label: 'Real device' },
      { nodeId: 'did:ad:node:tooshort', label: 'Corrupt entry' },
    ]);
    await gotoSync(page);

    await expect(page.getByText('Real device')).toBeVisible();
    // A node id that cannot be dialled is worse than absent: it would render a
    // device the user thinks is paired and which can never sync.
    await expect(page.getByText('Corrupt entry')).toHaveCount(0);
  });
});
