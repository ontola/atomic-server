import AxeBuilder from '@axe-core/playwright';
import { before } from './session-fixtures';
import { test, expect, type Locator } from './session-fixtures';
import {
  createTableFromDialog,
  currentDialog,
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

  test('labels fields by name and names the checkbox', async ({ page }) => {
    await createTableFromDialog(page, {
      template: /Grocery list/,
      name: 'Groceries',
    });
    await expect(page.getByRole('grid')).toBeVisible();
    await waitForGridInteractive(page);

    const add = page.getByPlaceholder('What do you need?');
    await add.fill('Milk');
    await add.press('Enter');

    // The empty draft already has row header 1. Wait for the created member,
    // so Open resource targets Milk rather than that temporary empty slot.
    await expect(
      page
        .getByRole('grid')
        .getByRole('gridcell', { name: 'Milk', exact: true }),
    ).toBeVisible();

    const rowHeader = page
      .locator('[role="rowheader"]')
      .filter({ hasText: /^1$/ });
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
    await test.info().attach('table-row-dialog', {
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

  test('fits a phone with the keyboard open, also with a long title', async ({
    page,
  }) => {
    await createTableFromDialog(page, {
      template: /Issue Tracker/,
      name: 'Tasks',
    });
    await page.getByRole('tab', { name: 'Board' }).click();
    const title =
      'Prepare the quarterly presentation for the municipality and agree on the invitations with everyone who takes part';
    const todo = page.getByTestId('kanban-column').filter({ hasText: 'todo' });
    await todo.getByRole('button', { name: 'Add Issue' }).first().click();

    const input = todo.getByPlaceholder('Issue title…');
    await input.fill(title);
    await input.press('Enter');
    await input.press('Escape');

    // The keyboard either shrinks the page (Chrome) or covers it (a web view,
    // where `useKeyboardInset` publishes how much).
    await page.setViewportSize({ width: 360, height: 380 });
    await todo
      .getByTestId('kanban-card')
      .getByRole('button', { name: 'Open', exact: true })
      .click();

    const dialog = currentDialog(page);

    const expectInside = async (element: Locator, height: number) => {
      await expect
        .poll(async () => {
          const box = await element.boundingBox();

          return (
            !!box &&
            box.x >= 0 &&
            box.y >= 0 &&
            box.x + box.width <= 360 &&
            box.y + box.height <= height
          );
        })
        .toBe(true);
    };

    const expectRowDialogFits = async () => {
      await expectInside(dialog, 380);
      const heading = dialog.getByRole('heading', { name: title });
      await expectInside(heading, 380);
      await expectInside(dialog.getByRole('button', { name: 'close' }), 380);
      await expectInside(dialog.getByRole('button', { name: 'More' }), 380);

      // Nothing of the title is scrolled away or cut off, and the content
      // still has a usable height.
      expect(
        await dialog
          .locator('header')
          .evaluate(el => el.scrollHeight - el.clientHeight),
      ).toBeLessThanOrEqual(1);
      expect(
        await dialog.locator('main').evaluate(el => el.clientHeight),
      ).toBeGreaterThan(80);
    };

    await expectRowDialogFits();
    await page.setViewportSize({ width: 360, height: 740 });
    await page.evaluate(() => {
      Object.defineProperty(window.visualViewport, 'height', { value: 380 });
      window.visualViewport!.dispatchEvent(new Event('resize'));
    });
    await expectRowDialogFits();

    // A dialog on top of it, with a footer.
    await dialog.getByRole('button', { name: 'More' }).click();
    await page.getByRole('menuitem', { name: 'Assign…' }).click();
    await expect(
      dialog.getByRole('heading', { name: 'Assign', exact: true }),
    ).toBeVisible();
    await expectInside(dialog, 380);
    await dialog.getByRole('button', { name: 'Invite someone else' }).click();
    await expectInside(dialog.getByRole('textbox'), 380);
    await expectInside(dialog.getByRole('button', { name: 'Back' }), 380);
  });
});
