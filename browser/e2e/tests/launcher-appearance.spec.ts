import { expect, test, type Page } from './fixtures';
import {
  before,
  editableTitle,
  FRONTEND_URL,
  getCurrentSubject,
  newResource,
  openSearchOverlay,
  reloadReconnected,
  searchInput,
  setTitle,
} from './test-utils';

// Install the bridge after boot so the browser uses the test server.
function captureLauncherCommands(launcher: Page) {
  return launcher.evaluateHandle(() => {
    type Args = { path?: string; itemId?: string };
    const commands: (Args & { command: string })[] = [];
    Object.assign(window, {
      __TAURI_INTERNALS__: {
        invoke(command: string, args?: Args) {
          if (command.startsWith('launcher_'))
            commands.push({ command, ...args });

          return Promise.resolve(null);
        },
      },
    });

    return commands;
  });
}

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

test('the launcher refreshes recent resources and previews the keyboard selection', async ({
  page,
  context,
}) => {
  await before({ page });
  await newResource('folder', page);
  await setTitle(page, 'Meeting notes');
  const notes = await getCurrentSubject(page);

  const launcher = await context.newPage();
  const desktop = { width: 680, height: 460 };
  await launcher.setViewportSize(desktop);
  await launcher.goto(`${FRONTEND_URL}/app/launcher`);
  const first = launcher.locator('[data-index="0"]');
  const input = searchInput(launcher);
  const preview = launcher.getByTestId('launcher-preview');
  const card = (subject: string) => preview.locator(`div[about="${subject}"]`);
  await expect(input).toHaveValue('');
  await expect(launcher.getByText('Recently opened')).toBeVisible();
  await expect(first).toContainText('Meeting notes');
  await expect(card(notes)).toContainText('Meeting notes');

  await newResource('folder', page);
  await setTitle(page, 'Planning');
  const planning = await getCurrentSubject(page);
  await launcher.evaluate(() =>
    window.dispatchEvent(new CustomEvent('atomic-launcher-show')),
  );
  await expect(first).toContainText('Planning');
  await expect(launcher.locator('[data-index="1"]')).toContainText(
    'Meeting notes',
  );
  await expect(card(planning)).toContainText('Planning');
  await expect(preview).toBeInViewport({ ratio: 1 });
  const listBox = await first.boundingBox();
  expect((await preview.boundingBox())!.x).toBeGreaterThanOrEqual(
    listBox!.x + listBox!.width,
  );
  await launcher.keyboard.press('ArrowDown');
  await expect(card(notes)).toBeVisible();
  await expect(card(planning)).toHaveCount(0);
  await expect(input).toBeFocused();

  await launcher.setViewportSize({ width: 402, height: 460 });
  await expect(preview).toBeHidden();
  await expect(first).toBeVisible();
  await launcher.setViewportSize(desktop);
  await expect(card(notes)).toBeVisible();

  // Neither actions nor unmatched-query fallbacks have a resource to preview.
  await input.fill('new meeting');
  await expect(
    launcher.getByTestId('palette-action-app-new-meeting'),
  ).toBeVisible();
  await expect(preview).toBeHidden();
  await input.fill('Book the workshop venue');
  await expect(
    launcher.getByTestId('palette-new-task-from-query'),
  ).toBeVisible();
  await expect(preview).toBeHidden();

  await input.fill('');
  await expect(card(planning)).toBeVisible();
  await launcher.locator('[data-index="1"]').hover();
  await expect(card(notes)).toContainText('Meeting notes');
  await expect(input).toBeFocused();
  const calls = await captureLauncherCommands(launcher);
  await launcher.getByTestId('launcher-preview-open').click();
  await expect
    .poll(() => calls.jsonValue())
    .toEqual([
      {
        command: 'launcher_open',
        path: `/app/show?${new URLSearchParams({ subject: notes })}`,
      },
    ]);
  await expect(launcher).toHaveURL(`${FRONTEND_URL}/app/launcher`);
});

test('opening a launcher result never sends a second command to hide it', async ({
  page,
  context,
}) => {
  await before({ page });
  await newResource('folder', page);
  const name = 'Workshop notes';
  await setTitle(page, name);
  const subject = await getCurrentSubject(page);
  const launcher = await context.newPage();
  const url = `${FRONTEND_URL}/app/launcher`;
  await launcher.goto(url);
  const input = searchInput(launcher);
  const first = launcher.locator('[data-index="0"]');
  await expect(first).toContainText(name);

  // launcher_open already hides the window. An extra launcher_hide would
  // give focus back to the app that was active before the shortcut.
  const calls = await captureLauncherCommands(launcher);

  const show = async () => {
    await launcher.evaluate(() =>
      window.dispatchEvent(new CustomEvent('atomic-launcher-show')),
    );
    await expect(input).toBeFocused();
    await expect(first).toContainText(name);
  };

  const hide = { command: 'launcher_hide' };
  const open = {
    command: 'launcher_open',
    path: `/app/show?${new URLSearchParams({ subject })}`,
  };

  await launcher.keyboard.press('Escape');
  expect(await calls.jsonValue()).toEqual([hide]);

  await show();
  await launcher.keyboard.press('Enter');
  expect(await calls.jsonValue()).toEqual([hide, open]);

  await show();
  await first.getByText(name, { exact: true }).click();
  await expect.poll(() => calls.jsonValue()).toEqual([hide, open, open]);
  await expect(launcher).toHaveURL(url);
});

test('the launcher hands an unmatched search to the main window as a named task', async ({
  page,
  context,
}) => {
  await before({ page });
  const launcher = await context.newPage();
  await launcher.goto(`${FRONTEND_URL}/app/launcher`);
  const input = searchInput(launcher);
  await expect(input).toBeFocused();
  const title = 'Review José’s "Q4" plan & budget';
  await input.fill(`  ${title}  `);
  const task = launcher.getByTestId('palette-new-task-from-query');
  await expect(task).toHaveText(`New task "${title}"`);
  await expect(
    launcher.locator('[data-index]:not([data-search-fallback])'),
  ).toHaveCount(0);

  // AI chat is offered first when a private drive is available. ArrowDown
  // stays on the task if it's the only row.
  const ai = launcher
    .locator('[data-index]')
    .filter({ hasText: 'Start AI Chat' });
  await expect(task).toHaveAttribute('data-index', String(await ai.count()));
  const calls = await captureLauncherCommands(launcher);
  await launcher.keyboard.press('ArrowDown');
  await launcher.keyboard.press('Enter');
  await expect
    .poll(() => calls.jsonValue())
    .toEqual([{ command: 'launcher_run', itemId: expect.any(String) }]);

  // Relay the exact id emitted by the launcher, including the encoded title.
  const [{ itemId }] = await calls.jsonValue();
  await page.evaluate(detail => {
    window.dispatchEvent(new CustomEvent('atomic-launcher-run', { detail }));
  }, itemId);
  await expect(editableTitle(page)).toHaveText(title);
  await reloadReconnected(page);
  await expect(editableTitle(page)).toHaveText(title);
  const subject = await getCurrentSubject(page);
  await page.getByRole('button', { name: 'My tasks', exact: true }).click();
  await expect(
    page.getByRole('main').getByRole('link', { name: title, exact: true }),
  ).toHaveAttribute('href', subject);
  expect(await calls.jsonValue()).toHaveLength(1);
});

test('the in-app palette offers a named task only for an unmatched query', async ({
  page,
}) => {
  await before({ page });
  const input = await openSearchOverlay(page);
  const task = page.getByTestId('palette-new-task-from-query');
  await expect(task).toHaveCount(0);
  await input.fill('new task');
  await expect(page.getByTestId('palette-action-app-new-task')).toBeVisible();
  await expect(task).toHaveCount(0);

  const title = 'Book the workshop venue';
  await input.fill(`  ${title}  `);
  await expect(task).toHaveText(`New task "${title}"`);
  await task.click();
  await expect(input).toBeHidden();
  await expect(editableTitle(page)).toHaveText(title);
});
