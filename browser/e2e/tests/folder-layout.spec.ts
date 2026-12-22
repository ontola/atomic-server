import { expect, test, type Page } from './fixtures';
import {
  before,
  openSubject,
  sidebarResourceLink,
  sidebarResourceRow,
  waitForSynced,
} from './test-utils';

test.beforeEach(before);

async function createProjects(page: Page) {
  // Folders created outside the New dialog can have no saved display style.
  const folderSubject = await page.evaluate(async () => {
    const store = window.store;

    const createFolder = async (parent: string, name: string) => {
      const folder = await store.newResource({
        parent,
        isA: 'https://atomicdata.dev/classes/Folder',
        propVals: { 'https://atomicdata.dev/properties/name': name },
      });
      await folder.save();

      return folder.subject;
    };

    const projects = await createFolder(store.getDrive()!, 'Projects');
    await createFolder(projects, 'Project notes');

    return projects;
  });
  await waitForSynced(page);

  return folderSubject;
}

test('keyboard reordering keeps folder navigation separate and Escape restores the tree', async ({
  page,
}) => {
  await createProjects(page);
  await page.evaluate(() =>
    localStorage.setItem('sidebarKeyboardDndEnabled', 'true'),
  );
  await page.reload();
  const row = sidebarResourceRow(page, 'Projects');
  const grip = row.getByRole('button', { name: 'Rearrange Projects' });
  const notes = sidebarResourceLink(page, 'Project notes');
  const zones = page.getByTestId('sidebar-drop-zones');
  await row.getByRole('button', { name: 'Expand folder' }).press('Enter');
  await expect(notes).toBeVisible();
  await expect(zones).toHaveCount(0);
  await grip.press('Space');
  await expect(zones).toBeVisible();
  await expect(notes).toBeHidden();
  // The drag preview must not duplicate the original navigation target.
  await expect(
    page.locator('[data-sidebar-id]').filter({ hasText: 'Projects' }),
  ).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(zones).toHaveCount(0);
  await expect(notes).toBeVisible();
  await notes.press('Enter');
  await expect(
    page.getByRole('main').getByRole('heading', { name: 'Project notes' }),
  ).toBeVisible();
});

test('folder layouts share children, context menus and creation in the same folder', async ({
  page,
}) => {
  const folderSubject = await createProjects(page);
  await openSubject(page, folderSubject);

  const main = page.getByRole('main');
  const list = main.getByRole('radio', { name: 'List View' });
  const grid = main.getByRole('radio', { name: 'Grid View' });
  const child = main.getByRole('link', { name: 'Project notes' });
  await expect(list).toBeChecked();
  await expect(main.getByRole('table')).toContainText('Project notes');
  await expect(main.getByTitle('New Document')).toBeVisible();
  await list.press('ArrowRight');
  await expect(grid).toBeChecked();
  await expect(main.getByRole('table')).toHaveCount(0);
  await expect(child).toBeVisible();

  await page.reload();
  await expect(grid).toBeChecked();
  await expect(main.getByTitle('New Document')).toBeVisible();
  await child.click({ button: 'right' });
  await expect(page.getByRole('menu')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await main.getByTitle('New resource', { exact: true }).click();
  await expect(page).toHaveURL(
    url =>
      url.pathname === '/app/new' &&
      url.searchParams.get('parentSubject') === folderSubject,
  );
});
