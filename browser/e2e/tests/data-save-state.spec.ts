import { test, expect } from './fixtures';
import {
  before,
  FRONTEND_URL,
  goOffline,
  waitForClientDbReady,
  waitForServerConnected,
  waitForSynced,
} from './test-utils';

test('data inspector reacts to an unsaved edit without replacing its resource', async ({
  page,
  context,
  browserDiagnostics,
}) => {
  await before({ page });
  const subject = await page.evaluate(async () => {
    const resource = await window.store.newResource({
      isA: 'https://atomicdata.dev/classes/Folder',
      parent: window.store.getDrive(),
      propVals: {
        'https://atomicdata.dev/properties/name': 'Save-state inspection',
      },
    });
    await resource.save();

    return resource.subject;
  });
  await page.goto(
    `${FRONTEND_URL}/app/data?subject=${encodeURIComponent(subject)}`,
  );
  await expect(
    page.getByRole('heading', { name: /Save-state inspection/ }).first(),
  ).toBeVisible();
  // Going offline in Chromium alone can leave a live socket until its first
  // commit times out. Wait for the local store and its offline save path.
  await waitForClientDbReady(page);
  await waitForServerConnected(page);
  await page.evaluate(() => window.store.disconnect());
  await page.waitForFunction(
    () => !window.store.getSyncStatus().serverConnected,
  );
  await goOffline(context, browserDiagnostics);
  await page.evaluate(async rowSubject => {
    const resource = window.store.getResourceLoading(rowSubject);
    await resource.set(
      'https://atomicdata.dev/properties/description',
      'An unsaved edit',
      false,
    );
  }, subject);
  const main = page.getByRole('main');
  const warning = main.getByText('Unsaved changes', { exact: true });
  const queued = main.getByText('Saved locally. Waiting to sync.');
  await expect(warning).toBeVisible();
  await main.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(queued).toBeVisible();
  await expect(warning).not.toBeVisible();
  await context.setOffline(false);
  await page.evaluate(() => window.store.reconnect());
  await waitForServerConnected(page);
  await waitForSynced(page);
  await expect(warning).not.toBeVisible();
  await expect(queued).not.toBeVisible();
});
