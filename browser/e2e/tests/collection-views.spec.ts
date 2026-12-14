import { createHash } from 'node:crypto';
import { test, expect, before, type Page } from './session-fixtures';
import { collectionCatalogUrl } from '../scripts/view-catalog.mjs';
import {
  createTableFromDialog,
  FRONTEND_URL,
  getCurrentSubject,
  inDialog,
  SERVER_URL,
  reloadReconnected,
  waitForSynced,
} from './test-utils';

const catalog = collectionCatalogUrl();
const frameSelector = '[data-testid="collection-view-frame"]';

async function configureCatalog(page: Page) {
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
}

test.describe('catalog collection views', () => {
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
    await configureCatalog(page);
    await before({ page });
  });

  test('Issues and Kanban use the same rows and keep the native Table tab', async ({
    page,
  }) => {
    // The shared hosted origin serves its SPA for unrecognized routes.
    await page.route(
      url => url.pathname === '/plugin-ui',
      route =>
        route.fulfill({
          contentType: 'text/html',
          body: '<!doctype html><title>Atomic</title>',
        }),
    );
    await createTableFromDialog(page, {
      template: /Issue Tracker/,
      name: 'Sandboxed tracker',
    });
    const frame = page.frameLocator(frameSelector);
    await expect(frame.getByTestId('kanban-board')).toBeVisible({
      timeout: 30_000,
    });

    const shellUrl = new URL(
      await page
        .locator(frameSelector)
        .evaluate((element: HTMLIFrameElement) => element.src),
    );
    expect(shellUrl.origin).toBe(new URL(FRONTEND_URL).origin);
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

  test('Issues shows live comment counts across legacy messages and chat logs', async ({
    page,
  }) => {
    await createTableFromDialog(page, {
      template: /Issue Tracker/,
      name: 'Tracker with comments',
    });
    const frame = page.frameLocator(frameSelector);
    await page.getByRole('button', { name: 'Add view' }).click();
    await page.getByTestId('menu-item-issues').click();
    await frame.getByRole('button', { name: /^New / }).click();
    const title = 'Investigate the warning';
    const input = frame.getByRole('textbox', { name: /^New .* title$/ });
    await input.fill(title);
    await input.press('Enter');
    const issue = frame.getByRole('listitem').filter({ hasText: title });
    await expect(issue).toBeVisible();
    const badge = issue.getByTestId('issue-comment-count');
    await expect(badge).toHaveCount(0);

    const row = await page.evaluate(
      async ({ table, issueTitle }) => {
        const store = window.store;
        const prefix = 'https://atomicdata.dev/';
        const subject = [...store.resources.values()].find(
          resource =>
            resource.title === issueTitle &&
            resource.get(prefix + 'properties/parent') === table,
        )?.subject;
        if (!subject) throw new Error('The saved issue was not loaded.');
        const comment = await store.newResource({
          parent: subject,
          isA: prefix + 'classes/Message',
          propVals: {
            [prefix + 'properties/about']: subject,
            [prefix + 'properties/description']: 'An older comment.',
          },
        });
        await comment.save();
        await store.notifyResourceManuallyCreated(comment);

        return subject;
      },
      { table: await getCurrentSubject(page), issueTitle: title },
    );
    await expect(badge).toHaveAccessibleName('1 comment, unread', {
      timeout: 30_000,
    });

    await page.evaluate(async subject => {
      const store = window.store;
      const prefix = 'https://atomicdata.dev/';
      const log = await store.newResource({
        parent: subject,
        isA: prefix + 'classes/ChatLog',
        propVals: {
          [prefix + 'properties/about']: subject,
        },
      });
      log.addChatLogEntry({
        a: store.getAgent()!.subject,
        t: 'A new comment.',
        c: Date.now(),
      });
      await log.save();
      await store.notifyResourceManuallyCreated(log);
    }, row);
    await expect(badge).toHaveAccessibleName('2 comments, unread', {
      timeout: 30_000,
    });
    await reloadReconnected(page);
    await expect(badge).toHaveText('2', { timeout: 30_000 });

    await issue.getByRole('button', { name: `Open ${title}` }).click();
    await page.getByTestId('navbar-comments-button').click();
    await expect(page.getByText('A new comment.')).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(subject => {
          const counts = JSON.parse(
            localStorage.getItem('atomic.comments.lastSeen') ?? '{}',
          );

          return counts[subject];
        }, row),
      )
      .toBe(2);
    await page.goBack();
    await expect(badge).toHaveAccessibleName('2 comments', { timeout: 30_000 });
  });

  test('an external view waits for approval and keeps its chosen date and release after reload', async ({
    page,
  }) => {
    const source = `export async function view({ root, store }) {
      const { bindings, canWrite } = await store.collection.snapshot();
      root.textContent = (canWrite ? 'Writable' : 'Read-only') + ' ' + bindings.date;
    }`;
    const bundle = {
      url: new URL('date-reader.js', catalog).href,
      version: '1.0.0',
      sha256: createHash('sha256').update(source).digest('hex'),
    };
    const headers = { 'Access-Control-Allow-Origin': '*' };
    let updated = false;
    let downloads = 0;
    await page.route(catalog, async route => {
      const fixture = await (await route.fetch()).json();
      fixture.entries.push({
        id: 'date-reader',
        type: 'collection-view',
        readOnly: true,
        name: 'Date reader',
        bindings: { date: { match: [{ datatype: 'timestamp' }] } },
        bundle: updated
          ? { ...bundle, version: '2.0.0', sha256: '0'.repeat(64) }
          : bundle,
        releases: updated ? [bundle] : [],
      });
      await route.fulfill({ json: fixture, headers });
    });
    await page.route(bundle.url, route => {
      downloads++;

      return route.fulfill({
        contentType: 'text/javascript',
        headers,
        body: source,
      });
    });

    await createTableFromDialog(page, {
      template: /Time tracker/,
      name: 'Two dates',
    });
    await page.getByRole('tab', { name: 'All entries' }).click();
    await waitForSynced(page);

    // Apps and the assistant hand off this URL. A cold link must wait for the
    // schema, then leave the original tabs intact when review is cancelled.
    const review = new URL('/app/show', FRONTEND_URL);
    review.searchParams.set('subject', await getCurrentSubject(page));
    review.searchParams.set('addView', 'date-reader');
    await page.goto(review.href);
    await inDialog(page, async (dialog, close) => {
      await expect(dialog.getByRole('combobox')).toBeVisible();
      await close('Cancel');
    });
    await expect(page).not.toHaveURL(/addView=/);
    await expect(page.getByRole('tab', { name: 'Date reader' })).toHaveCount(0);
    expect(downloads).toBe(0);
    await page.getByRole('tab', { name: 'All entries' }).click();
    await page.getByRole('button', { name: 'Add view' }).click();
    await page.getByTestId('menu-item-catalog/date-reader').click();
    let selected = '';
    const disclosure =
      /row titles and IDs \(subjects\).*IDs and values of the selected fields/;
    await inDialog(page, async (dialog, confirm) => {
      await expect(dialog.getByText(disclosure)).toBeVisible();
      const picker = dialog.getByRole('combobox');
      await expect(picker.getByRole('option', { name: 'Start' })).toHaveCount(
        1,
      );
      await expect(
        dialog.getByRole('button', { name: 'Add view' }),
      ).toBeDisabled();
      [selected] = await picker.selectOption({ label: 'End' });
      expect(downloads).toBe(0);
      await confirm('Add view');
    });

    const root = page.frameLocator(frameSelector).locator('#root');
    await expect(root).toHaveText('Read-only ' + selected, { timeout: 30_000 });
    expect(downloads).toBeGreaterThan(0);
    await waitForSynced(page);
    updated = true;
    await reloadReconnected(page);
    await expect(root).toHaveText('Read-only ' + selected, { timeout: 30_000 });

    // A saved View carries the pin, never permission to run on a new device.
    await page.evaluate(() => {
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith('collection-view:')) localStorage.removeItem(key);
      }
    });
    const beforeReload = downloads;
    await reloadReconnected(page);
    const open = page.getByRole('button', { name: 'Open view' });
    await expect(open).toBeVisible();
    await expect(page.getByText(disclosure)).toBeVisible();
    expect(downloads).toBe(beforeReload);
    await open.click();
    await expect(root).toHaveText('Read-only ' + selected, { timeout: 30_000 });

    // A direct edit to a saved View cannot authorize another URL, even
    // with an approved version and digest on the same catalog origin.
    const unlisted = new URL('unlisted.js', catalog).href;
    let unexpected = 0;
    await page.route(unlisted, route => {
      unexpected++;

      return route.fulfill({
        contentType: 'text/javascript',
        headers,
        body: source,
      });
    });
    await page.evaluate(
      async renderer => {
        const subject = new URL(location.href).searchParams.get('view')!;
        const view = await window.store.getResource(subject);
        await view.set(
          'https://atomicdata.dev/properties/view-renderer',
          renderer,
        );
        await view.save();
      },
      {
        ...bundle,
        url: unlisted,
        id: 'date-reader',
        bindings: { date: selected },
      },
    );
    await waitForSynced(page);
    await reloadReconnected(page);
    await expect(
      page.getByText('Saved view unavailable. Showing the table instead.'),
    ).toBeVisible();
    await expect(open).toHaveCount(0);
    await expect(page.locator(frameSelector)).toHaveCount(0);
    await expect(page.getByRole('grid')).toBeVisible();
    expect(unexpected).toBe(0);
    await page.getByRole('tab', { name: 'All entries' }).click();
    await expect(page.getByRole('grid')).toBeVisible();
  });

  test('rejects a changed bundle and allows the built-in renderer', async ({
    page,
  }) => {
    const origin = new URL(catalog).origin;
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

  test('Timer aligns totals with the sandboxed grid and opens native column dialogs', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await createTableFromDialog(page, {
      template: /Time tracker/,
      name: 'Sandboxed timer totals',
    });
    const timer = page.frameLocator(frameSelector);
    const input = timer.getByTestId('timer-new-input');
    await expect(input).toBeVisible({ timeout: 30_000 });

    await timer.getByRole('button', { name: 'Add column' }).click();
    await page.getByTestId('menu-item-text').click();
    await inDialog(page, async (dialog, closeDialogWith) => {
      await dialog.getByPlaceholder('New Column').fill('Review notes');
      await closeDialogWith('Create');
    });
    const notesHeading = timer.getByRole('columnheader', {
      name: /Review notes/i,
    });
    await expect(notesHeading).toBeVisible();

    await input.fill('Set up totals');
    await input.press('Enter');
    const entry = timer.getByRole('row').filter({ hasText: 'Set up totals' });
    await entry.getByTestId('timer-stop').click();
    await expect(entry.getByTestId('timer-resume')).toBeVisible();

    const nameCell = entry.getByRole('gridcell', { name: 'Set up totals' });
    await nameCell.click();
    await nameCell.press('Enter');
    const nameEditor = timer.getByRole('textbox', {
      name: 'Edit Name for Set up totals',
    });
    await nameEditor.fill('Edited timer entry');
    await nameEditor.press('Enter');
    await expect(
      timer.getByRole('gridcell', { name: 'Edited timer entry' }),
    ).toBeVisible();

    await expect(page.getByTestId('timer-tools-toggle')).toHaveCount(0);
    await expect(timer.getByRole('grid')).toBeVisible();
    const footer = timer.getByTestId('table-totals');
    await footer.getByRole('button', { name: 'Total Duration' }).click();
    await timer.getByTestId('menu-item-sum').click();
    await expect(footer).toHaveText(/Sum.*0:00:\d{2}/);
    await notesHeading
      .getByRole('button', { name: 'Edit Review notes' })
      .click();
    await page.getByTestId('menu-item-hide').click();
    await expect(notesHeading).toHaveCount(0);

    await footer.getByRole('button', { name: /the totals menu/ }).click();
    await timer.getByTestId('menu-item-breakdown').click();
    await inDialog(page, async dialog => {
      await dialog
        .getByTestId('breakdown-column')
        .selectOption({ label: 'Start' });
      await dialog.getByTestId('breakdown-save').click();
    });
    const breakdown = page.getByTestId('table-breakdown');
    await expect(breakdown).toContainText('1 rows');
    await expect(breakdown).toHaveText(/0:00:\d{2}/);
    await expect(page.getByRole('grid')).toHaveCount(0);

    await waitForSynced(page);
    await reloadReconnected(page);
    await expect(timer.getByTestId('timer-view')).toBeVisible({
      timeout: 30_000,
    });
    await expect(footer).toHaveText(/Sum.*0:00:\d{2}/);
    await expect(breakdown).toContainText('1 rows');
  });

  test('Calendar creates a row in the selected table', async ({ page }) => {
    await createTableFromDialog(page, {
      template: /Issue Tracker/,
      name: 'Sandboxed schedule',
    });
    const frame = page.frameLocator(frameSelector);
    await expect(frame.getByTestId('kanban-board')).toBeVisible({
      timeout: 30_000,
    });
    await waitForSynced(page);
    await page.getByRole('button', { name: 'Add view' }).click();
    await page.getByTestId('menu-item-calendar').click();
    await expect(page.getByRole('tab', { name: 'Calendar' })).toBeVisible({
      timeout: 45_000,
    });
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
      .getByRole('row')
      .filter({ has: frame.getByTestId('timer-resume') })
      .filter({ hasText: 'Tracked work' });
    await expect(completed.getByTestId('derived-duration')).toHaveText(
      duration ?? '',
    );

    await input.fill('Another timer');
    await input.press('Enter');
    const another = frame.getByRole('row').filter({ hasText: 'Another timer' });
    await expect(another.getByTestId('timer-stop')).toBeVisible();
    await expect(entry.getByTestId('timer-stop')).toHaveCount(0);
  });
  test('a read-only viewer sees the owner close an issue without a reload', async ({
    browser,
    page,
  }) => {
    const fixture = await page.evaluate(async () => {
      const store = window.store;
      const prefix = 'https://atomicdata.dev/';

      const save = async (
        className: string,
        parent: string,
        properties: Record<string, string | number | boolean | string[]>,
      ) => {
        const resource = await store.newResource({
          parent,
          isA: prefix + 'classes/' + className,
          propVals: Object.fromEntries(
            Object.entries(properties).map(([key, value]) => [
              prefix + 'properties/' + key,
              value,
            ]),
          ),
        });
        await resource.save();

        return resource.subject;
      };

      const drive = await store.getResource(store.getDrive()!);
      await drive.set('https://atomicdata.dev/properties/read', [
        'https://atomicdata.dev/agents/publicAgent',
      ]);
      await drive.save();
      const status = await save('Property', drive.subject, {
        shortname: 'closed',
        description: 'Whether the issue is closed',
        datatype: prefix + 'datatypes/boolean',
      });
      const rowClass = await save('Class', drive.subject, {
        shortname: 'issue',
        description: 'A shared issue',
        recommends: [prefix + 'properties/name', status],
      });
      const table = await save('Table', drive.subject, {
        name: 'Shared sandboxed tracker',
        classtype: rowClass,
      });
      const view = await save('View', table, {
        name: 'Issues',
        'view-kind': 'issues',
        'view-group-by': status,
      });
      const tableResource = await store.getResource(table);
      await tableResource.set('https://atomicdata.dev/properties/table-views', [
        view,
      ]);
      await tableResource.set(
        'https://atomicdata.dev/properties/table-default-view',
        view,
      );
      await tableResource.save();
      const row = await store.newResource({
        parent: table,
        isA: rowClass,
        propVals: {
          'https://atomicdata.dev/properties/name': 'Watch this issue',
          'https://atomicdata.dev/properties/createdAt': Date.now(),
          [status]: false,
        },
      });
      await row.save();

      return { table, view };
    });
    await waitForSynced(page);
    const url = new URL('/app/show', FRONTEND_URL);
    url.searchParams.set('subject', fixture.table);
    url.searchParams.set('view', fixture.view);
    await page.goto(url.href);
    const ownerFrame = page.frameLocator(frameSelector);
    const close = ownerFrame.getByRole('button', {
      name: 'Close Watch this issue',
    });
    await expect(close).toBeVisible({ timeout: 30_000 });

    const reader = await browser.newContext();

    try {
      const viewer = await reader.newPage();
      await configureCatalog(viewer);
      await viewer.goto(url.href);
      const viewerFrame = viewer.frameLocator(frameSelector);
      await expect(
        viewerFrame.getByRole('button', { name: 'Open Watch this issue' }),
      ).toBeVisible({ timeout: 30_000 });
      await expect(
        viewerFrame.getByRole('button', { name: /^New |^Close / }),
      ).toHaveCount(0);

      await close.click();
      await expect(
        viewerFrame.getByRole('button', { name: /1 Closed/ }),
      ).toBeVisible({ timeout: 30_000 });
      await viewerFrame.getByRole('button', { name: /Closed/ }).click();
      await expect(
        viewerFrame.getByRole('button', { name: 'Open Watch this issue' }),
      ).toBeVisible();
      await expect(
        viewerFrame.getByRole('button', { name: /Reopen Watch this issue/ }),
      ).toHaveCount(0);
    } finally {
      await reader.close();
    }
  });
});
