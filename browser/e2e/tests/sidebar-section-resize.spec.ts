// oxlint-disable no-await-in-loop
import { core, dataBrowser, taskSchema } from '@tomic/lib';
import { test, expect, type Locator, type Page } from './fixtures';
import { before } from './test-utils';
import { enableAIForTesting, setupAIRouteMocks } from './ai-mock';

test.use({
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
});

async function dragHeader(page: Page, header: Locator, dy: number) {
  await header.scrollIntoViewIfNeeded();
  const box = (await header.boundingBox())!;
  const x = box.x + 30;
  const y = box.y + box.height / 2;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x, y }],
  });

  for (let step = 1; step <= 8; step++) {
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x, y: y + (dy * step) / 8 }],
    });
    // Deliver a real gesture across frames instead of an instantaneous fling.
    await page.evaluate(
      () =>
        new Promise<void>(resolve => requestAnimationFrame(() => resolve())),
    );
  }

  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: [],
  });
  await cdp.detach();
  // Chromium suppresses taps for 500ms after a synthetic touch fling, even on
  // a plain touch-action:none button. Finish this gesture before the next one.
  await page.waitForTimeout(600);
}

test('mobile section headers resize without collapsing, persist height and retain actions', async ({
  page,
}) => {
  await setupAIRouteMocks(page);
  await enableAIForTesting(page);
  await before({ page });
  await page.evaluate(async () => {
    const store = window.store;
    const parent = await store.getAgent()!.privateDriveSubject();

    for (let index = 0; index < 14; index++) {
      const chat = await store.newResource({
        parent,
        isA: 'https://atomicdata.dev/01jtjxtsa9syxmfca2zx5gcnmj/class/ai-chat',
        propVals: {
          'https://atomicdata.dev/properties/name': `Resize chat ${index}`,
        },
      });
      await chat.save();
    }
  });
  const sidebar = page.getByTestId('sidebar');
  const toggle = page.getByRole('button', { name: /Show \/ hide sidebar/ });
  if (await sidebar.evaluate(el => getComputedStyle(el).opacity === '0'))
    await toggle.tap();
  const panel = sidebar.getByRole('group', { name: 'AI Chats' });
  await expect(panel.getByRole('link')).toHaveCount(14);
  const caret = panel.getByRole('button', {
    name: /^(Expand|Collapse) AI Chats$/,
  });
  const header = panel.getByRole('button', { name: 'AI Chats', exact: true });
  const location = page.url();
  await header.scrollIntoViewIfNeeded();
  // Panel headers share the touch bar height (SIDEBAR_BAR_HEIGHT_TOUCH, 2.5rem).
  expect((await header.boundingBox())!.height).toBeGreaterThanOrEqual(40);
  const start = (await panel.boundingBox())!.height;
  await dragHeader(page, header, 90);
  await expect(caret).toHaveAttribute('aria-expanded', 'true');
  await expect
    .poll(async () => (await panel.boundingBox())!.height)
    .toBeCloseTo(start - 90, 0);
  await expect
    .poll(() =>
      page.evaluate(() =>
        JSON.parse(localStorage.getItem('aiChatsPanelHeight')!),
      ),
    )
    .toBe(230);

  await dragHeader(page, header, -60);
  await expect
    .poll(async () => (await panel.boundingBox())!.height)
    .toBeCloseTo(start - 30, 0);
  await caret.tap();
  await expect(caret).toHaveAttribute('aria-expanded', 'false');
  await caret.tap();
  await expect(caret).toHaveAttribute('aria-expanded', 'true');
  expect(page.url()).toBe(location);
  await page.reload();
  if (await sidebar.evaluate(el => getComputedStyle(el).opacity === '0'))
    await toggle.tap();
  await expect
    .poll(async () => (await panel.boundingBox())!.height)
    .toBeCloseTo(start - 30, 0);
  await header.tap();
  await expect(page).toHaveURL(/\/app\/ai-chats/);
  await expect(sidebar).toHaveCSS('opacity', '0');
  await expect(
    page.getByRole('main').getByText('Resize chat 3', { exact: true }),
  ).toBeVisible();
  await expect(panel.getByRole('button', { name: 'New Chat' })).toHaveCount(0);
  await page
    .getByRole('main')
    .getByRole('button', { name: 'New Chat', exact: true })
    .tap();
  await expect(page.getByTestId('ai-sidebar')).toHaveAttribute('data-open', '');
  await expect(caret).toHaveAttribute('aria-expanded', 'true');
});

test('mobile My tasks panel resizes and a single tap checks off a task without closing the drawer', async ({
  page,
}) => {
  await before({ page });
  await page.evaluate(
    async ({ name, assignees, folder }) => {
      const store = window.store;
      const home = await store.privateDriveSubject();

      for (let i = 0; i < 8; i++) {
        const task = await store.newResource({
          parent: home,
          isA: folder,
          propVals: {
            [name]: `Assignment ${i}`,
            [assignees]: [store.getAgent()!.subject],
          },
        });
        await task.save();
        store.notifyResourceManuallyCreated(task);
      }
    },
    {
      name: core.properties.name,
      assignees: taskSchema.properties.assignees,
      folder: dataBrowser.classes.folder,
    },
  );
  const sidebar = page.getByTestId('sidebar');
  const toggle = page.getByRole('button', { name: /Show \/ hide sidebar/ });
  if (await sidebar.evaluate(el => getComputedStyle(el).opacity === '0'))
    await toggle.tap();
  const group = sidebar.getByRole('group', { name: 'My tasks' });
  await group.getByRole('button', { name: 'Expand My tasks' }).tap();
  const header = group.getByRole('button', { name: 'My tasks', exact: true });
  const caret = group.getByRole('button', { name: 'Collapse My tasks' });
  const checks = group.getByRole('checkbox');
  await expect(checks).toHaveCount(3);
  // The compact list may be shorter than its maximum height.
  const list = group.locator(
    `[id="${await caret.getAttribute('aria-controls')}"]`,
  );
  const start = (await list.boundingBox())!.height;
  await dragHeader(page, header, 40);
  await expect
    .poll(async () => (await list.boundingBox())!.height)
    .toBeCloseTo(start - 40, 0);
  await expect
    .poll(() =>
      page.evaluate(() =>
        JSON.parse(localStorage.getItem('tasksPanelHeight')!),
      ),
    )
    .toBeCloseTo(start - 40, 0);
  const location = page.url();
  const checked = (await checks.first().getAttribute('aria-label'))!;
  await checks.first().tap();
  await expect(group.getByRole('checkbox', { name: checked })).toHaveCount(0);
  await expect(checks).toHaveCount(3);
  await expect(sidebar).toHaveCSS('opacity', '1');
  expect(page.url()).toBe(location);
  await header.tap();
  await expect(page).toHaveURL(/\/app\/my-tasks/);
  await expect(sidebar).toHaveCSS('opacity', '0');
});

test('holding a mobile panel title opens the panel menu without navigating', async ({
  page,
}) => {
  await before({ page });
  const sidebar = page.getByTestId('sidebar');
  if (await sidebar.evaluate(el => getComputedStyle(el).opacity === '0'))
    await page.getByRole('button', { name: /Show \/ hide sidebar/ }).tap();
  await expect(sidebar).toHaveCSS('opacity', '1');
  const header = sidebar.getByTestId('tasks-open-page');
  await header.scrollIntoViewIfNeeded();
  const location = page.url();
  const box = (await header.boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }],
  });
  // Hold through the 500ms long-press gesture before releasing.
  await page.waitForTimeout(600);
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: [],
  });
  await cdp.detach();
  await expect(
    page.getByRole('menuitem', { name: 'Ontologies' }),
  ).toBeVisible();
  await expect(
    sidebar.getByRole('button', { name: 'Expand My tasks' }),
  ).toBeVisible();
  expect(page.url()).toBe(location);
});
