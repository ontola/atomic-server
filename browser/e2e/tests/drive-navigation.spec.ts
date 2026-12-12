import { expect, test } from './fixtures';
import {
  before,
  currentDriveTitle,
  FRONTEND_URL,
  newDrive,
  openConfigureDrive,
} from './test-utils';

test.beforeEach(before);

test('saving or forgetting a drive keeps settings open and the active drive unchanged', async ({
  page,
}) => {
  const { driveTitle, driveURL } = await newDrive(page);
  await openConfigureDrive(page);
  const list = page.getByTestId('my-drives');
  const saved = list.getByRole('button', { name: 'Save drive', pressed: true });
  const recent = page.getByText('Recently visited', { exact: true });
  await saved.press('Space');
  await expect(list.getByText(driveTitle)).toHaveCount(0);
  await expect(recent).toBeVisible();
  await page
    .getByRole('button', { name: 'Save drive', pressed: false })
    .press('Enter');
  await expect(list.getByText(driveTitle)).toBeVisible();
  await expect(recent).toHaveCount(0);
  await saved.click();
  await page.getByTitle('Remove drive from list').click();
  await expect(recent).toHaveCount(0);
  await expect(list.getByText(driveTitle)).toHaveCount(0);
  await expect(page).toHaveURL(/\/app\/settings\?section=drive$/);
  expect(await page.evaluate(() => window.store.getDrive())).toBe(driveURL);
});

test('opening a drive handles pasted links, keyboard controls and the current drive', async ({
  page,
}) => {
  const home = await page.evaluate(() => window.store.getDrive()!);
  const { driveTitle, driveURL } = await newDrive(page);
  await openConfigureDrive(page);
  const toggle = page.locator('[data-test="open-drive-by-url"]');
  await toggle.click();
  const input = page.getByTestId('drive-url-input');
  const open = page.locator('[data-test="drive-url-save"]');
  await expect(input).toBeFocused();
  await expect(toggle).toHaveAccessibleName('Cancel');
  await input.fill('not a drive');
  await expect(open).toBeDisabled();
  await input.press('Enter');
  await expect(currentDriveTitle(page)).toHaveText(driveTitle);
  await input.press('Escape');
  await expect(input).toHaveCount(0);
  await expect(toggle).toBeFocused();
  await expect(toggle).toHaveAccessibleName('Open a drive by URL');
  await toggle.press('Enter');
  await expect(input).toHaveValue('');
  const alias = driveURL.replace(
    /^(atomic|did:ad):/,
    driveURL.startsWith('atomic:') ? 'did:ad:' : 'atomic:',
  );
  await input.fill(` /app/show?subject=${encodeURIComponent(alias)} `);
  await expect(open).toBeDisabled();
  await input.fill(
    `  ${FRONTEND_URL}/app/show?subject=${encodeURIComponent(home)}  `,
  );
  await expect(open).toBeEnabled();
  await input.press('Enter');
  await expect(currentDriveTitle(page)).toHaveText('Dev drive');
  await expect(page.getByRole('main')).toHaveAttribute('about', home);
  expect(await page.evaluate(() => window.store.getDrive())).toBe(home);
});

test('private drive names stay locked in the breadcrumb, project names remain editable', async ({
  page,
}) => {
  const bar = page.getByLabel('Breadcrumbs');
  await expect(bar).toContainText('Dev drive');
  await expect(bar.getByTitle('Click to rename')).toHaveCount(0);
  const { driveTitle } = await newDrive(page);
  await expect(bar.getByTitle('Click to rename')).toHaveText(driveTitle);
});

test('each drive row offers one navigation target and keeps its other actions separate', async ({
  page,
}) => {
  const { driveTitle, driveURL } = await newDrive(page);
  await openConfigureDrive(page);
  const list = page.getByTestId('my-drives');
  await expect(list.locator('button a')).toHaveCount(0);
  const home = list.getByRole('radio', { name: /Dev drive/ });
  const project = list.getByRole('radio', { name: driveTitle });
  await expect(project).toBeChecked();
  await project.press('ArrowUp');
  await expect(home).toBeFocused();
  await expect(currentDriveTitle(page)).toHaveText(driveTitle);
  await home.press('Enter');
  await expect(currentDriveTitle(page)).toHaveText('Dev drive');
  await openConfigureDrive(page);
  await expect(home).toBeChecked();
  await list.getByText(driveTitle, { exact: true }).click();
  await expect(page.getByRole('main')).toHaveAttribute('about', driveURL);
  await expect(currentDriveTitle(page)).toHaveText(driveTitle);
});
