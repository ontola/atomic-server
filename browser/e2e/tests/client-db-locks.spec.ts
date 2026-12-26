/**
 * ClientDb Web Locks leadership — the basics.
 *
 * The ClientDb (WASM, single-writer) uses `navigator.locks` to elect ONE leader
 * tab per origin; other tabs are followers that proxy DB calls to the leader
 * over a BroadcastChannel. This verifies the election works and that a second
 * tab coexists without hard-failing. It also holds a forwarded call while the
 * leader tab closes and checks takeover in both Chromium and Firefox.
 */
import { canonicalizeScheme } from '@tomic/lib';
import { test, expect, type Page } from './fixtures';
import {
  before,
  FRONTEND_URL,
  waitForDriveSettled,
  waitForSynced,
} from './test-utils';

/** Poll until the tab's ClientDb is ready and reported no init error. */
async function expectClientDbReady(page: Page): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const s = window.store?.getSyncStatus();

          return {
            ready: s?.clientDbReady ?? false,
            error: s?.clientDbError ?? null,
          };
        }),
      { timeout: 15000 },
    )
    .toEqual({ ready: true, error: null });
}

// A follower can use the leader's DB before its own editor has loaded.
async function waitForEditor(page: Page) {
  await page.waitForFunction(() => {
    const drive = window.store.getDrive();

    return !!drive && !!window.store.resources.get(drive)?.getLoroDoc();
  });
}

test.describe('ClientDb Web Locks leadership', () => {
  test.beforeEach(before);
  test.afterEach(async ({ context, browserName }, testInfo) => {
    // Navigating to about:blank during teardown can cancel Firefox's WASM
    // download and emit a socket warning. Close the ready tabs directly.
    if (browserName === 'firefox' && testInfo.status === 'passed') {
      const tabs = context.pages();
      await Promise.all(tabs.map(waitForEditor));
      await Promise.all(tabs.map(tab => tab.close()));
    }
  });

  test('a second tab coexists under the shared origin lock', async ({
    page,
    context,
  }) => {
    // `before()` left `page` as the elected leader for this origin.
    await expectClientDbReady(page);

    // A second tab shares the origin's Web Locks namespace. It must become a
    // follower (not hard-fail election) and stay usable — on Firefox too.
    const page2 = await context.newPage();
    await page2.goto(FRONTEND_URL);
    await expectClientDbReady(page2);
  });

  test('making one drive local updates an open tab and keeps the other drive syncing', async ({
    page,
    context,
  }) => {
    test.slow();
    await expectClientDbReady(page);
    const { hosted, local } = await page.evaluate(async () => {
      const store = window.store;
      const first = store.getDrive()!;
      const second = await store.createDrive('Keep on this device', {
        personal: false,
      });

      return { hosted: first, local: second.subject };
    });
    await waitForSynced(page);

    const settings = `${FRONTEND_URL}/app/settings?section=sync&drive=${encodeURIComponent(local)}`;
    const other = await context.newPage();
    await other.goto(settings);
    await other.waitForFunction(
      drive => window.store?.getDrive() === drive,
      local,
    );
    await waitForDriveSettled(other);
    await expect(
      other.getByRole('button', { name: 'Disconnect', exact: true }),
    ).toBeVisible();

    // Read the node directly. Both tabs use the same local database, so a
    // change visible to the other tab alone says nothing about server sync.
    const serverVersion = async (drive: string) => {
      const items = await page.evaluate(
        subject =>
          window.store.getDefaultWebSocket()!.driveInventory(subject, ''),
        drive,
      );
      const root = items.find(
        item => canonicalizeScheme(item.subject) === canonicalizeScheme(drive),
      );
      if (!root) throw new Error(`Missing drive on server: ${drive}`);

      return root.vv;
    };

    const hostedBefore = await serverVersion(hosted);
    const localBefore = await serverVersion(local);
    await page.evaluate(drive => window.store.makeDriveLocal(drive), local);
    const localSummary = 'You can sync this drive with another browser.';
    await expect(other.getByText(localSummary)).toBeVisible();

    // Save from the tab that did not initiate the change, before it closes.
    await other.evaluate(
      async drives => {
        for (const drive of drives) {
          const resource = await window.store.getResource(drive);
          await resource.set(
            'https://atomicdata.dev/properties/description',
            'Edited in the second tab',
          );
          await resource.save();
        }
      },
      [local, hosted],
    );
    await waitForSynced(other);
    await expect.poll(() => serverVersion(hosted)).not.toEqual(hostedBefore);

    // A fresh tab must recover both the policy and the edit without sessionStorage.
    await other.close();
    const reopened = await context.newPage();
    await reopened.goto(settings);
    await expect(reopened.getByText(localSummary)).toBeVisible();
    expect(
      await reopened.evaluate(
        async drive =>
          (await window.store.getResource(drive)).get(
            'https://atomicdata.dev/properties/description',
          ),
        local,
      ),
    ).toBe('Edited in the second tab');
    expect(await serverVersion(local)).toEqual(localBefore);
  });

  test('a pending follower call completes after the leader tab closes', async ({
    page,
    context,
  }) => {
    await expectClientDbReady(page);
    const page2 = await context.newPage();
    await page2.goto(FRONTEND_URL);
    await expectClientDbReady(page2);

    await page.evaluate(() => {
      const db = window.store!.getClientDb()! as unknown as {
        sendToWorker: (msg: { type: string }) => Promise<unknown>;
      };
      const original = db.sendToWorker.bind(db);

      db.sendToWorker = msg => {
        if (msg.type === 'flush') {
          (window as typeof window & { __dbBlocked?: boolean }).__dbBlocked =
            true;

          return new Promise(() => {});
        }

        return original(msg);
      };
    });
    await page2.evaluate(() => {
      const state = window as typeof window & { __dbHandoff?: string };
      state.__dbHandoff = 'pending';
      void window
        .store!.getClientDb()!
        .flush()
        .then(
          () => {
            state.__dbHandoff = 'resolved';
          },
          error => {
            state.__dbHandoff = `failed: ${error}`;
          },
        );
    });
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as typeof window & { __dbBlocked?: boolean }).__dbBlocked,
        ),
      )
      .toBe(true);

    await page.close();
    // The SDK allows a 2 s election and 15 s to open the new worker.
    // The flush must resolve before its own 30 s RPC deadline.
    await page2.waitForFunction(
      () =>
        (window as typeof window & { __dbHandoff?: string }).__dbHandoff !==
        'pending',
      undefined,
      { timeout: 20_000 },
    );
    expect(
      await page2.evaluate(
        () => (window as typeof window & { __dbHandoff?: string }).__dbHandoff,
      ),
    ).toBe('resolved');
  });
});
