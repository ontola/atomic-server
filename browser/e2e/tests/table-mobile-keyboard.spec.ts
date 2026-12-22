import { before } from './session-fixtures';
import { test, expect } from './session-fixtures';
import {
  enterGridEdit,
  focusCell,
  typeInActiveGridCell,
  waitForTableBuild,
} from './test-utils';

/**
 * #2943: on a phone, editing a cell near the bottom of a tall table opened and
 * closed the on-screen keyboard in a loop. The keyboard shrinks the grid
 * (`useAvailableHeight`), the list kept its scroll offset, and the edited row
 * fell out of react-window's rendered range: its editor unmounted, focus was
 * lost and the keyboard closed again.
 *
 * Shrinking the viewport stands in for the keyboard opening.
 */
test.describe('table on a phone', () => {
  test.beforeEach(before);

  test('the edited row stays focused when the keyboard shrinks the grid', async ({
    page,
  }) => {
    test.slow();

    await page.getByTitle('New Table').first().click();
    await page.getByPlaceholder('New Table').fill('Keyboard Test');
    await page.locator('dialog[open] button:has-text("Create")').click();
    await waitForTableBuild(page);
    await page.keyboard.press('Escape');

    await focusCell(page, page.getByRole('gridcell').first());

    // Enough rows to fill a phone screen several times over.
    for (let i = 1; i <= 30; i++) {
      await enterGridEdit(page);
      await typeInActiveGridCell(page, `row${i}`);
    }

    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 390, height: 844 });

    // Keyboard navigation scrolls the active (bottom) row into view.
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowDown');
    await enterGridEdit(page);

    const editor = page.locator('[role="grid"] input').first();
    await expect(editor).toBeInViewport();

    // The keyboard opens: the visual viewport loses about 40% of its height.
    await page.setViewportSize({ width: 390, height: 480 });

    // Give the grid's resize observers a few frames to settle.
    await page.waitForTimeout(500);
    await expect(editor).toBeFocused();
    await expect(editor).toBeInViewport();

    await typeInActiveGridCell(page, 'typed with the keyboard open');
  });
});
