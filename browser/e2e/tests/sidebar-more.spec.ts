import { ai, core, dataBrowser } from '@tomic/lib';
import { expect, test, type Page } from './fixtures';
import {
  before,
  reloadReconnected,
  sidebarResourceRow,
  waitForClientDbReady,
} from './test-utils';

test.beforeEach(before);

async function seedSidebar(page: Page, location: 'drive' | 'folder') {
  await waitForClientDbReady(page);
  await page.evaluate(
    async ({ nested, chat, folder, doc, name, sortOrder }) => {
      const store = window.store;
      const drive = store.getDrive()!;

      const create = async (
        parent: string,
        isA: string,
        title: string,
        position?: number,
      ) => {
        const child = await store.newResource({
          parent,
          isA,
          propVals: {
            [name]: title,
            ...(position ? { [sortOrder]: position } : {}),
          },
        });
        await child.save();

        return child.subject;
      };

      // Save in order so the fixture has deterministic page boundaries.
      // A full first page of hidden children must not bury the only folder.
      if (nested) {
        for (let i = 0; i < 51; i++) {
          await create(drive, chat, `Private chat ${i}`);
        }
      }

      const parent = nested ? await create(drive, folder, 'Projects') : drive;
      await create(parent, chat, 'Private chat before the documents');

      for (let i = 1; i <= 52; i++) {
        await create(parent, doc, `Project brief ${i}`, i);
      }

      await create(parent, chat, 'Private chat after the documents');
    },
    {
      nested: location === 'folder',
      chat: ai.classes.aiChat,
      folder: dataBrowser.classes.folder,
      doc: dataBrowser.classes.document,
      name: core.properties.name,
      sortOrder: dataBrowser.properties.sortOrder,
    },
  );
  await reloadReconnected(page);
  await waitForClientDbReady(page);
}

async function showMore(page: Page) {
  const url = page.url();
  const sidebar = page.getByTestId('sidebar');
  // Scope to the resource tree. AI chats have their own separate panel.
  const tree = sidebar.locator('[data-sidebar-id]');
  const briefs = tree.getByRole('link', { name: /^Project brief / });
  const chats = tree.getByRole('link', { name: /^Private chat / });
  const more = sidebar.getByTestId('sidebar-more');
  await expect(briefs).toHaveCount(50);
  await expect(chats).toHaveCount(0);
  await expect(more).toHaveRole('button');
  await expect(more).toHaveAccessibleName('Show more');
  await more.click();
  await expect(briefs).toHaveCount(52);
  await expect(briefs).toHaveText(
    Array.from({ length: 52 }, (_, i) => `Project brief ${i + 1}`),
  );
  await expect(chats).toHaveCount(0);
  await expect(more).toHaveCount(0);
  await expect(page).toHaveURL(url);
}

test('hidden drive children do not bury a folder or produce a spurious Show more', async ({
  page,
}) => {
  await seedSidebar(page, 'folder');
  const projects = sidebarResourceRow(page, 'Projects');
  await expect(projects).toBeVisible();
  await expect(page.getByTestId('sidebar-more')).toHaveCount(0);
  await projects.getByRole('button', { name: 'Expand folder' }).click();
  await showMore(page);
});

test('Show more expands the current drive without dismissing the mobile sidebar', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await seedSidebar(page, 'drive');
  const sidebar = page.getByTestId('sidebar');
  // A connected socket can precede the drive opening, which closes the drawer.
  await expect(
    page
      .getByRole('main')
      .getByRole('link', { name: /^Project brief / })
      .first(),
  ).toBeVisible();
  await expect(sidebar).toHaveCSS('opacity', '0');
  await page.getByRole('button', { name: /Show \/ hide sidebar/ }).click();
  await expect(sidebar).toHaveCSS('opacity', '1');
  await showMore(page);
  await expect(sidebar).toHaveCSS('opacity', '1');
});
