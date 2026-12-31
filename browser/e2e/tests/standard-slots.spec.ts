import { test, expect, type Page } from '@playwright/test';
import {
  before,
  currentDriveTitle,
  FRONTEND_URL,
  getDevDriveSecret,
  openTaskInput,
  signIn,
  waitForClientDbFlush,
  waitForSynced,
} from './test-utils';
import { openSidebarPanels } from './fixtures';
import {
  enableAIForTesting,
  sendChatMessage,
  setupAIRouteMocks,
} from './ai-mock';

/**
 * Two browsers of one person, out of each other's reach, both add a first task
 * and start a first AI chat. Afterwards there is one Tasks table and one place
 * for the chats, with everything in it.
 *
 * Making slots is off in the app (`isSlotMintingEnabled`), so this turns it on.
 * `SLOT_MINTING=off` runs the same story without: it has to fail then.
 * Between unhosted drives, what a paired device or a Cloud Vault restore would
 * bring is carried over by hand.
 */
const MINTING = process.env.SLOT_MINTING !== 'off';
const SHOTS = process.env.SLOT_SHOTS;

const setMinting = async (page: Page) => {
  await page.waitForFunction(() => !!window.atomicE2E);
  await page.evaluate(
    on => window.atomicE2E!.tomicLib.setSlotMinting(on),
    MINTING,
  );
};

const show = (page: Page, subject: string) =>
  page.goto(`${FRONTEND_URL}/app/show?subject=${encodeURIComponent(subject)}`);

/** Gives `to` everything `from` has in memory of its drives. */
async function carry(from: Page, to: Page) {
  const updates = await from.evaluate(() => {
    const { encodeB64 } = window.atomicE2E!.tomicLib;

    return [...window.store.resources.values()]
      .filter(r => r.isReady() && /^atomic:(?!agent:)/.test(r.subject))
      .map(
        r => [r.subject, r.getLoroDoc()?.export({ mode: 'update' })] as const,
      )
      .filter(([, update]) => !!update)
      .map(([subject, update]) => [subject, encodeB64(update!)] as const);
  });
  await to.evaluate(list => {
    const { decodeB64 } = window.atomicE2E!.tomicLib;

    for (const [subject, update] of list)
      window.store.applyIncoming({
        subject,
        loroBytes: decodeB64(update),
        source: 'peer-sync',
        forceNotify: true,
      });
  }, updates);
  await waitForClientDbFlush(to);
}

const shot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  // The start screen fades out over the page.
  await page.waitForTimeout(2000);
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
};

for (const hosted of [true, false]) {
  const kind = hosted ? 'hosted' : 'unhosted';

  test(`two offline browsers share a first task and a first AI chat (${kind} drive)`, async ({
    browser,
  }) => {
    test.setTimeout(300_000);
    const contexts = await Promise.all(
      [0, 1].map(() =>
        browser.newContext({
          deviceScaleFactor: 2,
          viewport: { width: 1440, height: 900 },
        }),
      ),
    );
    const [a, b] = await Promise.all(contexts.map(c => c.newPage()));

    try {
      for (const page of [a, b]) {
        await openSidebarPanels(page.context());
        await setupAIRouteMocks(page);
        await enableAIForTesting(page);
      }

      await before({ page: a });
      const [drive, home] = await a.evaluate(async unhosted => {
        const { store } = window;
        const work = await store.createDrive('Shared work', {
          personal: false,
          unhosted,
        });
        const personal = await store.privateDriveSubject();
        if (unhosted) store.registerUnhostedDrive(personal);
        await store.getResource(personal);

        return [work.subject, personal];
      }, !hosted);
      await waitForSynced(a);

      await b.goto(FRONTEND_URL);
      await signIn(b, await getDevDriveSecret(a));

      if (!hosted) {
        await b.evaluate(
          drives => drives.forEach(d => window.store.registerUnhostedDrive(d)),
          [drive, home],
        );
        await b.waitForFunction(() => !!window.atomicE2E);
        await carry(a, b);
      }

      for (const page of [a, b]) {
        await show(page, drive);
        await page
          .getByRole('button', { name: 'Set as current drive' })
          .click({ timeout: 30_000 });
        await expect(currentDriveTitle(page)).toHaveText('Shared work');
        await page.getByTestId('tasks-open-page').click();
        await expect(
          page.getByRole('main').getByText('No open tasks assigned to you'),
        ).toBeVisible({ timeout: 30_000 });
        // Back to the drive, with the AI sidebar loaded, before going offline.
        await currentDriveTitle(page).click();
        await page.getByTestId('navbar-ai-button').click();
        await expect(
          page.getByTestId('ai-sidebar').locator('[contenteditable="true"]'),
        ).toBeVisible({ timeout: 30_000 });
        await waitForSynced(page);
        await setMinting(page);
      }

      if (hosted) await Promise.all(contexts.map(c => c.setOffline(true)));

      for (const [page, who] of [
        [a, 'first'],
        [b, 'second'],
      ] as const) {
        await sendChatMessage(page, `Hello from the ${who} browser`);
        await expect(
          page.getByText('This is a mock AI response.').first(),
        ).toBeVisible({ timeout: 30_000 });
        await page.getByTestId('tasks-open-page').click();
        const main = page.getByRole('main');
        const input = await openTaskInput(main);
        await input.fill(`Task of the ${who} browser`);
        await input.press('Enter');
        await expect(
          main.getByTestId('issue-row').filter({ hasText: `the ${who}` }),
        ).toBeVisible({ timeout: 30_000 });
      }

      if (hosted) {
        await Promise.all(contexts.map(c => c.setOffline(false)));

        for (const page of [a, b]) {
          await page.evaluate(() => window.store.reconnect());
          await waitForSynced(page, 60_000);
        }
      } else {
        await carry(a, b);
        await carry(b, a);
      }

      for (const [i, page] of [a, b].entries()) {
        await show(page, drive);
        const sidebar = page.getByTestId('sidebar');
        await expect(sidebar.getByText('Tasks', { exact: true })).toHaveCount(
          1,
          { timeout: 45_000 },
        );
        const found = await page.evaluate(
          async ([drv, personal]) => {
            const { store } = window;
            const { CollectionBuilder, core, dataBrowser, ai } =
              window.atomicE2E!.tomicLib;
            const under = async (parent: string, isA: string, d: string) =>
              new CollectionBuilder(store)
                .setDrive(d)
                .setProperty(core.properties.parent)
                .setValue(parent)
                .addFilter({ property: core.properties.isA, value: isA })
                .setPageSize(100)
                .build()
                .getAllMembers();
            const tasks = await under(drv, dataBrowser.classes.table, drv);
            const views = await under(tasks[0], dataBrowser.classes.view, drv);
            const folders = await under(
              personal,
              dataBrowser.classes.folder,
              personal,
            );
            const chats = await Promise.all(
              folders.map(f => under(f, ai.classes.aiChat, personal)),
            );

            return {
              tables: tasks.length,
              views: views.length,
              chats: chats.map(c => c.length).filter(Boolean),
            };
          },
          [drive, home] as const,
        );
        expect(found).toEqual({ tables: 1, views: 4, chats: [2] });

        // Both chats are listed; their folder is not.
        const panel = page.getByTestId('ai-chats-panel');
        await expect(panel.getByRole('link')).toHaveCount(2, {
          timeout: 30_000,
        });
        await expect(
          sidebar.getByRole('link', { name: 'AI Chats', exact: true }),
        ).toHaveCount(0);
        await shot(page, `sidebar-${kind}-${i}`);

        const table = await page.evaluate(
          d => window.atomicE2E!.tomicLib.slotId(d, 'tasks'),
          drive,
        );
        await show(page, table);
        const main = page.getByRole('main');

        for (const who of ['first', 'second'])
          await expect(
            main.getByText(`Task of the ${who} browser`).first(),
          ).toBeVisible({ timeout: 30_000 });

        for (const view of ['Board', 'Assigned to me', 'Schedule', 'All tasks'])
          await expect(
            main.getByText(view, { exact: true }).first(),
          ).toBeVisible();
        await shot(page, `task-board-${kind}-${i}`);
        await main.getByText('All tasks', { exact: true }).first().click();
        await expect(
          main.getByText('Task of the second browser').first(),
        ).toBeVisible();
        await shot(page, `task-table-${kind}-${i}`);
      }

      // Space usage is measured by the server.
      if (hosted) {
        await a.goto(
          `${FRONTEND_URL}/app/storage?drive=${encodeURIComponent(home)}`,
        );
        await expect(a.getByText('AI chats (2)').first()).toBeVisible({
          timeout: 30_000,
        });
        await shot(a, 'space-usage');
      }
    } finally {
      await Promise.all(contexts.map(c => c.close()));
    }
  });
}
