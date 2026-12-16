import { expect, test } from './fixtures';
import {
  before,
  FRONTEND_URL,
  getCurrentSubject,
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

  // Install the bridge after boot so the browser uses the test server.
  // launcher_open already hides the window. An extra launcher_hide would
  // give focus back to the app that was active before the shortcut.
  const calls = await launcher.evaluateHandle(() => {
    const commands: { command: string; path?: string }[] = [];
    Object.assign(window, {
      __TAURI_INTERNALS__: {
        invoke(command: string, args?: { path?: string }) {
          if (command.startsWith('launcher_'))
            commands.push({ command, ...args });

          return Promise.resolve(null);
        },
      },
    });

    return commands;
  });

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
