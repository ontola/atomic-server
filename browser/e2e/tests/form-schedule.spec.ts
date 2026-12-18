import { test, expect } from './fixtures';
import { before, createForm, waitForSynced } from './test-utils';

test.beforeEach(before);

test('one calendar click saves a form date without having to pick a time', async ({
  page,
  browserName,
  browserDiagnostics,
}) => {
  await createForm(page, 'Appointment');
  const settings = page.getByRole('tab', { name: 'Settings' });
  await settings.click();

  const opens = page.getByTestId('schedule-open-input');
  const closes = page.getByTestId('schedule-close-input');
  const openingTime = page.getByTestId('schedule-open-input-time');
  const closingTime = page.getByTestId('schedule-close-input-time');
  const calendar = page.getByRole('dialog', { name: 'Choose date' });

  async function pickDay(day: string) {
    const cell = calendar.locator(
      `[data-date$="-${day}"]:not([data-adjacent])`,
    );
    const value = await cell.getAttribute('data-date');
    await cell.click();
    await expect(calendar).toBeHidden();

    return page.evaluate(
      iso => new Date(iso + 'T12:00').toLocaleDateString(),
      value,
    );
  }

  await page
    .getByRole('group', { name: 'Opens', exact: true })
    .getByRole('button', { name: 'Open calendar' })
    .click();
  const start = await pickDay('10');
  await expect(opens).toHaveValue(start);
  await expect(openingTime).toHaveValue('00:00');
  await closes.press('Alt+ArrowDown');
  const end = await pickDay('24');
  await expect(closes).toHaveValue(end);
  await expect(closingTime).toHaveValue('23:59');
  await waitForSynced(page);

  if (browserName === 'firefox') {
    browserDiagnostics.expect(
      'warning',
      /^\[WS\] close code=1001 reason="" wasClean=true opened=true$/,
      'Firefox reports the clean socket close on reload and teardown.',
      2,
      undefined,
      { optional: true },
    );
  }

  await page.reload();
  await settings.click();
  await expect(opens).toHaveValue(start);
  await expect(openingTime).toHaveValue('00:00');
  await expect(closes).toHaveValue(end);
  await expect(closingTime).toHaveValue('23:59');

  await openingTime.fill('09:30');
  await opens.press('Alt+ArrowDown');
  await expect(opens).toHaveValue(await pickDay('11'));
  await expect(openingTime).toHaveValue('09:30');
  await page.getByTitle('Clear open date').click();
  await expect(opens).toHaveValue('');
  await expect(closes).toHaveValue(end);
});
