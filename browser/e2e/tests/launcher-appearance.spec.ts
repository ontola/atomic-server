import { expect, test } from './fixtures';
import {
  before,
  FRONTEND_URL,
  openSearchOverlay,
  searchInput,
} from './test-utils';

test('the desktop launcher uses the in-app palette’s rounded edge', async ({
  page,
}) => {
  await before({ page });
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
  expect(await appearance()).toEqual(inApp);
  expect(await panel.boundingBox()).toEqual({ x: 0, y: 0, ...size });
  await expect(page.locator('body')).toHaveCSS(
    'background-color',
    'rgba(0, 0, 0, 0)',
  );
  await searchInput(page).fill('new meeting');
  await expect(
    page.getByTestId('palette-action-app-new-meeting'),
  ).toBeVisible();
});
