import { core, dataBrowser, urls } from '@tomic/lib';
import { test, expect } from './fixtures';
import { before } from './test-utils';

test('sidebar shortcuts wrap above the account and stay put as panels open', async ({
  page,
}) => {
  // The shared fixture normally opens these panels before the first render.
  await page.addInitScript(() => {
    if (!['http:', 'https:'].includes(location.protocol)) return;
    localStorage.setItem('favoritesPanelHeight.open', 'false');
    localStorage.setItem('sharedWithMePanelHeight.open', 'false');
  });
  await before({ page });
  await page.evaluate(
    async ({ favorite, shared, name, folder }) => {
      const store = window.store;
      const home = await store.getResource(await store.privateDriveSubject());
      const projects = await store.newResource({
        parent: home.subject,
        isA: folder,
        propVals: { [name]: 'Projects' },
      });
      await projects.save();
      await home.set(favorite, [projects.subject]);
      await home.set(shared, [projects.subject]);
      await home.save();
    },
    {
      favorite: urls.properties.favorites,
      shared: core.properties.sharedWithMe,
      folder: dataBrowser.classes.folder,
      name: core.properties.name,
    },
  );
  const sidebar = page.getByTestId('sidebar');
  const grid = sidebar.getByTestId('sidebar-shortcuts');
  const tasks = grid.getByRole('button', { name: 'My tasks' });
  const apps = grid.getByRole('button', { name: 'Expand Apps' });
  const favorites = grid.getByRole('button', { name: 'Expand Favorites' });
  const shared = grid.getByRole('button', { name: 'Expand Shared with me' });
  await expect(favorites).toBeVisible();
  await expect(shared).toBeVisible();
  await expect(tasks.locator('svg')).toBeVisible();
  await expect(tasks).toHaveText('Tasks');

  const edge = (await sidebar.boundingBox())!.width - 2;
  await page.mouse.move(edge, 180);
  await page.mouse.down();
  await page.mouse.move(200, 180);
  await page.mouse.up();
  await expect(sidebar).toHaveCSS('width', '200px');
  const first = (await tasks.boundingBox())!;
  const last = (await apps.boundingBox())!;
  expect(last.y).toBeGreaterThan(first.y);
  expect(last.x + last.width).toBeLessThanOrEqual(200);
  expect(last.y + last.height).toBeLessThanOrEqual(
    (await sidebar.getByTestId('account-menu').boundingBox())!.y,
  );

  await favorites.press('Enter');
  await shared.click();
  await expect(grid.getByTestId('favorite-item')).toBeVisible();
  await expect(grid.getByTestId('shared-with-me-item')).toBeVisible();
  await expect(
    grid.getByRole('button', { name: 'Collapse Favorites' }),
  ).toHaveAttribute('aria-expanded', 'true');
  expect(await tasks.boundingBox()).toEqual(first);
  expect(await apps.boundingBox()).toEqual(last);
  await tasks.click();
  await expect(page.getByRole('heading', { name: 'My tasks' })).toBeVisible();
  await expect(tasks).toHaveAttribute('aria-current', 'page');
});
