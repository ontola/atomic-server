import { test, expect, type Page } from './fixtures';
import {
  before,
  editableTitle,
  getCurrentSubject,
  newDrive,
  reloadReconnected,
  searchInput,
  waitForSynced,
} from './test-utils';

async function nameNewTask(page: Page, name: string) {
  const title = editableTitle(page);
  await expect(title).toBeFocused();
  await expect(title).toHaveValue('New task');
  // Locator typing would move focus, masking a broken keyboard handoff.
  await page.keyboard.type(name);
  await expect(title).toHaveValue(name);
  await page.keyboard.press('Enter');
  await expect(title).toHaveText(name);
}

async function openMyTasks(page: Page) {
  await page.getByRole('button', { name: 'My tasks', exact: true }).click();
  await expect(page).toHaveURL(/\/app\/my-tasks/);
  await expect(page.getByRole('heading', { name: 'My tasks' })).toBeVisible();
}

async function addTask(page: Page, name: string) {
  const input = page
    .getByRole('main')
    .getByRole('textbox', { name: 'New task', exact: true });
  await input.fill(name);
  // A second Return while saving must not create another copy.
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  const done = page.getByRole('button', { name: `Done ${name}`, exact: true });
  await expect(done).toBeVisible();
  await waitForSynced(page);
  await expect(done).toHaveCount(1);
  await expect(page).toHaveURL(/\/app\/my-tasks/);
  await expect(input).toHaveValue('');
  await expect(input).toBeFocused();
}

test.describe('My tasks', () => {
  test.beforeEach(before);

  for (const source of ['cmd+k', 'desktop launcher']) {
    test(`${source} focuses and selects the new task title once`, async ({
      page,
    }) => {
      const drive = await getCurrentSubject(page);

      if (source === 'cmd+k') {
        const mac = await page.evaluate(() =>
          navigator.platform.includes('Mac'),
        );
        await page.keyboard.press(mac ? 'Meta+k' : 'Control+k');
        await searchInput(page).fill('new task');
        await expect(
          page.getByTestId('palette-action-app-new-task'),
        ).toHaveAttribute('data-index', '0');
        await page.keyboard.press('Enter');
      } else {
        // The native launcher forwards the chosen action id to the main window.
        await page.evaluate(() => {
          window.dispatchEvent(
            new CustomEvent('atomic-launcher-run', { detail: 'app-new-task' }),
          );
        });
      }

      const name = 'Prepare the agenda';
      await nameNewTask(page, name);
      const title = editableTitle(page);

      // Revisit while the same store still holds recent creation events.
      await page.goBack();
      await expect(page.locator(`main[about="${drive}"]`)).toBeVisible();
      await page.goForward();
      await expect(title).toHaveText(name);
      await expect(title).not.toBeFocused();

      await reloadReconnected(page);
      await expect(title).toHaveText(name);
    });
  }

  test('complete and reopen a task without hovering', async ({ page }) => {
    await openMyTasks(page);
    const main = page.getByRole('main');
    const empty = main.getByText('No open tasks');
    await expect(empty).toBeVisible();
    await expect(
      main.getByRole('button', { name: /^Open\b/, pressed: true }),
    ).toBeVisible();
    const name = 'Prepare the agenda';
    await addTask(page, name);

    // Playwright considers opacity: 0 visible, so check the unhovered style too.
    await page.mouse.move(0, 0);
    const done = main.getByRole('button', {
      name: `Done ${name}`,
      exact: true,
    });
    await expect(done).toHaveCSS('opacity', '1');
    await done.click();
    await expect(empty).toBeVisible();
    await main.getByRole('button', { name: /^Done\b/, pressed: false }).click();
    await expect(
      main.getByRole('button', { name: /^Done\b/, pressed: true }),
    ).toBeVisible();
    await main
      .getByRole('button', { name: `Reopen ${name}`, exact: true })
      .click();
    await main.getByRole('button', { name: /^Open\b/, pressed: false }).click();
    await expect(done).toBeVisible();
    await reloadReconnected(page);
    await expect(done).toBeVisible();
  });

  test('defaults to this drive and can include another drive', async ({
    page,
  }) => {
    await openMyTasks(page);
    const main = page.getByRole('main');
    const here = main.getByRole('button', { name: /^This drive\b/ });
    const all = main.getByRole('button', { name: /^All drives\b/ });
    await expect(here).toHaveAttribute('aria-pressed', 'true');
    await addTask(page, 'Plan the workshop');
    await newDrive(page);
    await openMyTasks(page);
    await expect(here).toHaveAttribute('aria-pressed', 'true');
    await expect(main.getByText('No open tasks')).toBeVisible();

    await addTask(page, 'Review the proposal');
    const previous = main.getByText('Plan the workshop', { exact: true });
    const current = main.getByText('Review the proposal', { exact: true });
    await expect(previous).toBeHidden();
    await all.click();
    await expect(all).toHaveAttribute('aria-pressed', 'true');
    await expect(previous).toBeVisible();
    await expect(current).toBeVisible();
    await here.click();
    await expect(previous).toBeHidden();
    await expect(current).toBeVisible();
  });
});
