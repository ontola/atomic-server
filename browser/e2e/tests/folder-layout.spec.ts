import { expect, test } from './fixtures';
import { before, openSubject, waitForSynced } from './test-utils';

test.beforeEach(before);

test('folder layouts share children, context menus and creation in the same folder', async ({
  page,
}) => {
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
