import { test, expect, before } from './session-fixtures';
import {
  createTableFromDialog,
  FRONTEND_URL,
  SERVER_URL,
  reloadReconnected,
} from './test-utils';

const catalog = process.env.ATOMIC_VIEW_CATALOG_URL;
const frameSelector = '[data-testid="collection-view-frame"]';

test.describe('catalog collection views', () => {
  test.skip(
    !catalog,
    'Set ATOMIC_VIEW_CATALOG_URL to the atomic-plugins catalog.',
  );

  test.beforeEach(async ({ page, browserDiagnostics }) => {
    browserDiagnostics.expect(
      'error',
      /Failed to load resource: net::ERR_(?:FAILED|TUNNEL_CONNECTION_FAILED)/,
      'A service worker reload can request the public font CSS outside Playwright routing in a restricted network.',
      2,
      /^https:\/\/fonts\.googleapis\.com\//,
      { optional: true },
    );
    test.setTimeout(120_000);
    await page.route(
      /(?:fonts\.googleapis\.com|\/@webfonts\/webfonts\.css)/,
      route => route.fulfill({ contentType: 'text/css', body: '' }),
    );
    await page.route(
      'https://atomicdata.dev/properties/allowsOnly',
      async route => {
        const url = new URL('/path', SERVER_URL);
        url.searchParams.set('path', route.request().url());
        const response = await page.request.get(url.href, {
          headers: { Accept: 'application/ad+json' },
        });
        const resource = await response.json();
        resource['@id'] = route.request().url();
        await route.fulfill({
          contentType: 'application/ad+json',
          headers: { 'Access-Control-Allow-Origin': '*' },
          json: resource,
        });
      },
    );

    await page.addInitScript(
      ({ url, origin }) => {
        if (url && window === window.top && location.origin === origin)
          localStorage.setItem('view-catalog-url', url);
      },
      { url: catalog, origin: new URL(FRONTEND_URL).origin },
    );
    await before({ page });
  });

  test('Issues and Kanban use the same rows and keep the native Table tab', async ({
    page,
  }) => {
    await createTableFromDialog(page, {
      template: /Issue Tracker/,
      name: 'Sandboxed tracker',
    });
    const frame = page.frameLocator(frameSelector);
    await expect(frame.getByTestId('kanban-board')).toBeVisible({
      timeout: 30_000,
    });

    const isolated = await page
      .locator(frameSelector)
      .evaluate(
        (element: HTMLIFrameElement) =>
          element.contentDocument === null &&
          element.sandbox.value === 'allow-scripts',
      );
    expect(isolated).toBe(true);
    await page.getByRole('button', { name: 'Add view' }).click();
    await page.getByTestId('menu-item-issues').click();
    await frame.getByRole('button', { name: /^New / }).click();
    await frame
      .getByRole('textbox', { name: /^New .* title$/ })
      .fill('Change shared row');
    await frame.getByRole('textbox', { name: /^New .* title$/ }).press('Enter');
    await frame
      .getByRole('button', { name: 'Close Change shared row' })
      .click();
    await frame.getByRole('button', { name: /Closed/ }).click();
    await expect(
      frame.getByRole('button', { name: 'Reopen Change shared row' }),
    ).toBeVisible();

    await page.getByRole('tab', { name: 'Board' }).click();
    await expect(
      frame.getByTestId('kanban-card').filter({ hasText: 'Change shared row' }),
    ).toBeVisible();
    await reloadReconnected(page);
    await expect(
      frame.getByTestId('kanban-card').filter({ hasText: 'Change shared row' }),
    ).toBeVisible();
    await page.getByRole('tab', { name: 'All issues', exact: true }).click();
    await expect(page.getByRole('grid')).toBeVisible();
  });

  test('rejects a changed bundle and allows the built-in renderer', async ({
    page,
  }) => {
    const origin = new URL(catalog!).origin;
    await page.route(
      url => url.origin === origin && url.pathname.endsWith('/kanban.js'),
      route =>
        route.fulfill({
          contentType: 'text/javascript',
          headers: { 'Access-Control-Allow-Origin': '*' },
          body: "export function view({ root }) { root.textContent = 'Unexpected bundle'; }",
        }),
    );
    await createTableFromDialog(page, {
      template: /Issue Tracker/,
      name: 'Verified tracker',
    });
    await expect(
      page.getByText('Collection view integrity check failed.'),
    ).toBeVisible({ timeout: 30_000 });
    await page.getByTestId('collection-view-fallback').click();
    await expect(page.getByTestId('kanban-board')).toBeVisible();
  });
  test('Calendar creates a row in the selected table', async ({ page }) => {
    await createTableFromDialog(page, {
      template: /Issue Tracker/,
      name: 'Sandboxed schedule',
    });
    await page.getByRole('button', { name: 'Add view' }).click();
    await page.getByTestId('menu-item-calendar').click();
    const frame = page.frameLocator(frameSelector);
    await expect(frame.getByTestId('calendar-view')).toBeVisible({
      timeout: 30_000,
    });
    await frame.locator('[data-today]').getByTestId('calendar-day-add').click();
    await frame
      .getByRole('textbox', { name: 'New event title' })
      .fill('Scoped event');
    await frame
      .getByRole('textbox', { name: 'New event title' })
      .press('Enter');
    await expect(
      frame
        .getByTestId('calendar-day')
        .getByTestId('calendar-event')
        .filter({ hasText: 'Scoped event' }),
    ).toBeVisible();
    await page.getByRole('tab', { name: 'All issues', exact: true }).click();
    await expect(
      page.getByRole('gridcell', { name: 'Scoped event' }),
    ).toBeVisible();
  });

  test('Timer stops a running row and starts again without overwriting it', async ({
    page,
  }) => {
    await createTableFromDialog(page, {
      template: /Time tracker/,
      name: 'Sandboxed timer',
    });
    const frame = page.frameLocator(frameSelector);
    const input = frame.getByTestId('timer-new-input');
    await expect(input).toBeVisible({ timeout: 30_000 });
    await input.fill('Tracked work');
    await input.press('Enter');
    const entry = frame.getByRole('row').filter({ hasText: 'Tracked work' });
    await expect(entry.getByTestId('timer-cell-action')).toHaveAttribute(
      'data-running',
      'true',
    );
    await entry.getByTestId('timer-stop').click();
    await expect(entry.getByTestId('timer-resume')).toBeVisible();
    const duration = await entry.getByTestId('derived-duration').textContent();
    await entry.getByTestId('timer-resume').click();
    await expect(entry).toHaveCount(2);
    await expect(entry.getByTestId('timer-resume')).toHaveCount(1);
    await expect(entry.getByTestId('timer-stop')).toHaveCount(1);
    const completed = frame
      .locator('tr:has([data-testid="timer-resume"])')
      .filter({ hasText: 'Tracked work' });
    await expect(completed.getByTestId('derived-duration')).toHaveText(
      duration ?? '',
    );
  });
});
