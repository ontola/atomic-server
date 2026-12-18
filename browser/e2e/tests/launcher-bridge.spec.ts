import { expect, test } from './fixtures';
import {
  before,
  FRONTEND_URL,
  newResource,
  setTitle,
  waitForSynced,
} from './test-utils';

test('the floating launcher searches in the main window without loading a second store', async ({
  page,
  context,
}) => {
  await before({ page });
  await newResource('folder', page);
  await setTitle(page, 'Budget meeting');
  await waitForSynced(page);
  const folder = page.url();
  await newResource('folder', page);
  await setTitle(page, 'Planning');
  await waitForSynced(page);

  // Two real pages. Only the native event relay between them is simulated.
  await context.addInitScript(() => {
    const channel = new BroadcastChannel('launcher-test');
    const handlers = new Map<string, (event: { payload: unknown }) => void>();
    channel.onmessage = ({ data }) =>
      handlers.get(data.name)?.({ payload: data.payload });
    const emit = (name: string, payload: unknown) =>
      channel.postMessage({ name, payload });
    Object.assign(window, {
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
      __TAURI_INTERNALS__: {
        transformCallback: (handler: unknown) => handler,
        async invoke(
          command: string,
          args: {
            event: string;
            handler: (event: { payload: unknown }) => void;
            request: unknown;
            results: unknown;
            path: string;
          },
        ) {
          if (command === 'plugin:event|listen') {
            handlers.set(args.event, args.handler);
          } else if (command === 'launcher_request') {
            emit('atomic-launcher-request', args.request);
          } else if (command === 'launcher_results') {
            emit('atomic-launcher-results', args.results);
          } else if (command === 'launcher_open') {
            window.dispatchEvent(
              new CustomEvent('atomic-launcher-open', { detail: args.path }),
            );
          } else if (command === 'launcher_hide') {
            emit('atomic-launcher-hidden', null);
          }
        },
      },
    });
  });
  await page.reload();
  await expect(page.getByRole('main')).toContainText('Planning');
  await expect(page).not.toHaveURL(folder);
  const panel = await context.newPage();
  await panel.setViewportSize({ width: 680, height: 460 });
  const requests: string[] = [];
  panel.on('request', request => requests.push(request.url()));
  await panel.goto(FRONTEND_URL + '/launcher.html');
  const input = panel.getByRole('combobox');
  await expect(input).toBeFocused();
  await expect(panel.getByRole('option').first()).toContainText('Planning');
  await input.fill('new meeting');
  await expect(
    panel.getByTestId('palette-action-app-new-meeting'),
  ).toBeVisible();
  await input.press('Escape');
  await panel.evaluate(() =>
    window.dispatchEvent(new CustomEvent('atomic-launcher-show')),
  );
  await expect(input).toHaveValue('');
  await expect(input).toBeFocused();
  await input.fill('Budget');
  await expect(panel.getByRole('option').first()).toContainText(
    'Budget meeting',
  );
  expect(await panel.evaluate(() => 'store' in window)).toBe(false);
  expect(
    requests.filter(url =>
      /\.wasm|\/src\/App\.tsx|\/search\?|\/query\?/.test(url),
    ),
  ).toEqual([]);
  await input.press('Enter');
  await expect(page).toHaveURL(folder);
});
