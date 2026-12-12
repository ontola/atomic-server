import { expect, test } from './fixtures';
import { before } from './test-utils';

test.use({ locale: 'nl-NL' });
test.beforeEach(before);

test('Switch drive opens the localized sidebar menu from More and search', async ({
  page,
}) => {
  const sidebar = page.getByTestId('sidebar');
  const label = 'Van schijf wisselen';
  // The drive page also has a switcher. Only the sidebar one should open.
  const trigger = sidebar.getByTitle(label, { exact: true });
  const menu = page.getByRole('menu');
  const filter = menu.getByRole('textbox');

  const expectSwitcherOpen = async () => {
    await expect(sidebar).toHaveCSS('opacity', '1');
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await expect(menu.getByText('Privéschijf', { exact: true })).toBeVisible();
    await expect(filter).toBeFocused();
  };

  await page.mouse.move(600, 150);
  await page.keyboard.press('Backslash');
  await expect(sidebar).toHaveCSS('opacity', '0');
  await page.locator('[data-test="context-menu"]').click();
  await filter.fill(label);
  await menu.getByRole('menuitem', { name: label, exact: true }).click();
  await expectSwitcherOpen();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(trigger).toBeFocused();

  // The sidebar also stays open on hover after the menu closes.
  await page.locator('[data-test="sidebar-toggle"]').click();
  await page.mouse.move(600, 150);
  await expect(sidebar).toHaveCSS('opacity', '0');
  await page.getByTestId('navbar-search').click();
  const search = page.getByPlaceholder('Zoek naar resources...');
  await search.fill(label);
  await expect(
    page.getByTestId('palette-action-app-switch-drive'),
  ).toBeVisible();
  await search.press('Enter');
  await expectSwitcherOpen();
  await menu.getByRole('menuitem', { name: 'Alle schijven bekijken' }).click();
  await expect(page).toHaveURL(/\/app\/settings\?section=drive$/);
});
