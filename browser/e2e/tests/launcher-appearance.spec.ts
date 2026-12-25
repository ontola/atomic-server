import { expect, test } from './fixtures';
import {
  before,
  FRONTEND_URL,
  newResource,
  openSearchOverlay,
  searchInput,
  setTitle,
} from './test-utils';

test('the desktop launcher shows only the rounded search palette', async ({
  page,
}) => {
  await before({ page });
  const skipLink = page.locator(
    'a[href="#skip-to-content"]:not(#skip-to-content)',
  );
  await expect(skipLink).toHaveCount(1);
  await openSearchOverlay(page);
  const panel = page.getByTestId('overlay-panel');
  const appearance = () =>
    panel.evaluate(element => {
      const { backgroundColor, border, borderRadius } =
        getComputedStyle(element);

      return { backgroundColor, border, borderRadius };
    });
  const inApp = await appearance();
  expect(parseFloat(inApp.borderRadius)).toBeGreaterThan(0);

  const size = { width: 680, height: 460 };
  await page.setViewportSize(size);
  await page.goto(`${FRONTEND_URL}/app/launcher`);
  await expect(panel).toBeVisible();
  await expect(skipLink).toHaveCount(0);
  await expect(searchInput(page)).toBeFocused();
  expect(await appearance()).toEqual(inApp);
  expect(await panel.boundingBox()).toEqual({ x: 0, y: 0, ...size });
  await expect(page.locator('body')).toHaveCSS(
    'background-color',
    'rgba(0, 0, 0, 0)',
  );
  // The OS reuses the same window on subsequent Option+A presses.
  await page.keyboard.type('old query');
  await expect(searchInput(page)).toHaveValue('old query');
  await page.evaluate(() =>
    window.dispatchEvent(new CustomEvent('atomic-launcher-show')),
  );
  await expect(searchInput(page)).toHaveValue('');
  await expect(searchInput(page)).toBeFocused();
  await expect(skipLink).toHaveCount(0);
  await page.keyboard.type('new meeting');
  await expect(
    page.getByTestId('palette-action-app-new-meeting'),
  ).toBeVisible();
});

test('the launcher picks up recent resources from the main window on every show', async ({
  page,
  context,
}) => {
  await before({ page });
  await newResource('folder', page);
  await setTitle(page, 'Meeting notes');

  const launcher = await context.newPage();
  await launcher.goto(`${FRONTEND_URL}/app/launcher`);
  const first = launcher.locator('[data-index="0"]');
  await expect(searchInput(launcher)).toHaveValue('');
  await expect(launcher.getByText('Recently opened')).toBeVisible();
  await expect(first).toContainText('Meeting notes');

  await newResource('folder', page);
  await setTitle(page, 'Planning');
  await launcher.evaluate(() =>
    window.dispatchEvent(new CustomEvent('atomic-launcher-show')),
  );
  await expect(first).toContainText('Planning');
  await expect(launcher.locator('[data-index="1"]')).toContainText(
    'Meeting notes',
  );
});
