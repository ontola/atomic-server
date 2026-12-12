import { expect, test, type Page } from './storage-fixtures';
import {
  before,
  createTableFromDialog,
  enterGridEdit,
  inDialog,
  reloadGrid,
  typeInActiveGridCell,
  waitForGridInteractive,
} from './test-utils';

test.beforeEach(before);

async function addDateColumn(page: Page, name: string, withTime: boolean) {
  await page.getByRole('button', { name: 'Add column' }).click();
  await page.getByTestId('menu-item-date').click();
  await inDialog(page, async (dialog, closeDialogWith) => {
    await dialog.getByPlaceholder('New Column').fill(name);
    if (withTime) await dialog.getByLabel('Include Time').check();
    await closeDialogWith('Create');
  });
  await expect(page.getByRole('button', { name, exact: true })).toBeVisible();
}

test('calendar keys stay in the picker and Tab commits local dates and times to the grid', async ({
  page,
  browserName,
  browserDiagnostics,
}) => {
  if (browserName === 'firefox') {
    browserDiagnostics.expect(
      'warning',
      /^\[JavaScript Warning: "This site appears to use a scroll-linked positioning effect\./,
      'Firefox can report scroll anchoring when the virtual grid scrolls into view.',
      2,
      undefined,
      { optional: true },
    );
    browserDiagnostics.expect(
      'warning',
      /^\[WS\] close code=1001 reason="" wasClean=true opened=true$/,
      'Firefox reports the clean socket close on reload and teardown.',
      2,
      undefined,
      { optional: true },
    );
  }

  await createTableFromDialog(page, { name: 'Rehearsals' });
  await page.keyboard.press('Escape');
  await addDateColumn(page, 'Booked', false);
  await addDateColumn(page, 'Starts', true);
  await waitForGridInteractive(page);
  await enterGridEdit(page);
  await typeInActiveGridCell(page, 'Sound check');
  await page.keyboard.press('Tab');

  const row = page.locator('[aria-rowindex="2"]');
  const date = row.locator(':scope > [aria-colindex="3"]');
  const starts = row.locator(':scope > [aria-colindex="4"]');
  const dateInput = date.locator('input[type="text"]');
  const startsInput = starts.locator('input[type="text"]');
  const picker = page.getByRole('dialog');
  const day = (iso: string) => picker.locator(`[data-date="${iso}"]`);

  await expect(dateInput).toBeFocused();
  await dateInput.fill('2028-02-28');
  await page.keyboard.press('Alt+ArrowDown');
  await expect(day('2028-02-28')).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(day('2028-02-29')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(day('2028-03-07')).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(day('2028-02-29')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(picker).toBeHidden();
  await expect(dateInput).toBeFocused();
  await page.keyboard.press('Tab');

  await expect(startsInput).toBeFocused();
  await startsInput.fill('2028-03-25T19:00');
  await starts.getByRole('button', { name: 'Open calendar' }).click();
  await day('2028-03-26').click();
  const time = picker.getByRole('textbox', { name: 'Time', exact: true });
  await expect(time).toBeFocused();
  // Amsterdam clocks skip from 02:00 to 03:00 on this date.
  await time.fill('02:30');
  await expect(picker.getByRole('button', { name: 'Apply' })).toBeDisabled();
  await time.press('Enter');
  await expect(time).toBeFocused();
  await time.fill('00:45');
  await time.press('Enter');
  await expect(picker).toBeHidden();
  await expect(startsInput).toBeFocused();
  await page.keyboard.press('Shift+Tab');

  // Escape first dismisses the picker, then cancels the pending cell edit.
  await expect(dateInput).toBeFocused();
  await dateInput.fill('2028-04-30');
  await page.keyboard.press('Alt+ArrowDown');
  await expect(day('2028-04-30')).toBeFocused();
  await page.keyboard.press('PageDown');
  await expect(day('2028-05-30')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(picker).toBeHidden();
  await expect(dateInput).toBeFocused();
  await expect(dateInput).toHaveValue('2028-04-30');
  await page.keyboard.press('Escape');
  await expect(dateInput).toHaveCount(0);
  await page.keyboard.press('ArrowRight');
  await expect(starts).toBeFocused();

  // In Amsterdam, 00:45 on the first day of summer time is March 25 in UTC.
  await reloadGrid(page);
  await expect(row).toContainText('Sound check');
  await expect(date).toHaveText(/29\/0?2\/2028/);
  await expect(starts).toHaveText(/26\/0?3\/2028.*00:45/);

  // The same picker can sit inside the row dialog. Escape belongs to the
  // innermost surface and must leave the form open with its draft intact.
  const header = row.getByRole('rowheader');
  await header.hover();
  await header.getByTitle('Open resource').click();
  const form = page.locator('dialog[open]');
  await form.getByRole('button', { name: /^Edit starts$/i }).click();
  const field = form.getByRole('textbox', { name: /Starts/i });
  await expect(field).toBeFocused();
  await field.press('Alt+ArrowDown');
  const calendar = page.getByRole('dialog', { name: 'Choose date and time' });
  await expect(calendar.locator('[data-date="2028-03-26"]')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(calendar).toBeHidden();
  await expect(field).toBeFocused();
  await expect(field).toHaveValue('26/03/2028 00:45');
});
