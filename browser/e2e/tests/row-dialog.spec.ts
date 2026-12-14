import AxeBuilder from '@axe-core/playwright';
import { before } from './session-fixtures';
import { test, expect } from './session-fixtures';
import {
  createTableFromDialog,
  editableTitle,
  waitForGridInteractive,
} from './test-utils';

/**
 * The row dialog is where a table row is read and edited as a form (#1796).
 * Its labels are the property names a person gave the columns, each a link
 * to its property, and every input is named by its label.
 *
 * The "Each child in a list should have a unique key" warning that editing a
 * value used to log is caught by the browser-diagnostics fixture: it only
 * shows with the i18n transform, which vitest does not run.
 */
test.describe('row dialog', () => {
  test.beforeEach(before);

  test('labels fields by name and names the checkbox', async ({
    page,
  }, testInfo) => {
    await createTableFromDialog(page, {
      template: /Grocery list/,
      name: 'Groceries',
    });
    await expect(page.getByRole('grid')).toBeVisible();
    await waitForGridInteractive(page);

    const add = page.getByPlaceholder('What do you need?');
    await add.fill('Milk');
    await add.press('Enter');

    // Quick-add is asynchronous; row 1 already exists as an empty draft.
    // Open the created item, not whichever resource had that position earlier.
    const row = page
      .getByRole('grid')
      .getByRole('row')
      .filter({
        has: page.getByRole('gridcell', { name: 'Milk', exact: true }),
      });
    await expect(row).toBeVisible();
    const rowHeader = row.getByRole('rowheader');
    await rowHeader.hover();
    await rowHeader.getByTitle('Open resource').click();

    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText('Milk').first()).toBeVisible();

    // Names, not shortnames.
    const bought = dialog.locator('label', { hasText: 'Bought' });
    await expect(bought).toBeVisible();
    await expect(
      dialog.locator('label', { hasText: 'Quantity' }),
    ).toBeVisible();

    // The name is a link to the property, with no separate icon after it.
    const boughtLink = bought.getByRole('link', {
      name: 'Bought',
      exact: true,
    });
    await expect(boughtLink).toHaveAttribute('href', /.+/);
    await expect(
      dialog.getByRole('link', { name: /in a new tab/ }),
    ).toHaveCount(0);

    // Editing the Bought value shows a checkbox named after its label.
    await bought
      .locator('xpath=ancestor::*[1]')
      .getByTitle('Click to add a value')
      .click();
    await expect(
      dialog.getByRole('checkbox', { name: 'Bought' }),
    ).toBeVisible();

    const { violations } = await new AxeBuilder({ page })
      .include('dialog[open]')
      .withRules(['label', 'link-name'])
      .analyze();
    expect(violations.map(v => `${v.id}: ${v.nodes.length}`)).toEqual([]);
    await testInfo.attach('table-row-dialog', {
      body: await page.screenshot(),
      contentType: 'image/png',
    });

    // Following the name opens the property.
    const url = page.url();
    await dialog
      .locator('label', { hasText: 'Price' })
      .getByRole('link', { name: 'Price', exact: true })
      .click();
    await expect.poll(() => page.url()).not.toBe(url);
    await expect(editableTitle(page)).toHaveText(/^price$/i);
  });
});
