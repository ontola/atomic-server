import test, { expect } from './fixtures';
import {
  before,
  inDialog,
  openCurrentDrive,
  openDriveSettings,
  openSubject,
  testFilePath,
} from './test-utils';

// A built-in class whose page is the generic one, so a package may claim it.
const BOOKMARK = 'https://atomicdata.dev/class/Bookmark';

test.beforeEach(async ({ page }, testInfo) => {
  // Self-hosted: no account service. 204 is its no-account answer.
  await page.route('**/api/me', route => route.fulfill({ status: 204 }));
  await before({ page }, testInfo);
});

/**
 * A view-only package that names `viewClasses` in its plugin.json is the
 * default view of those classes: a resource of one opens in the package's
 * view, in the app frame, which is told which resource it is showing.
 */
test('a packaged view is the default view of its classes', async ({ page }) => {
  await openCurrentDrive(page);
  const settings = await openDriveSettings(page);
  const chooser = page.waitForEvent('filechooser');
  await settings.getByText('Upload App').click();
  await (await chooser).setFiles(testFilePath('default-view-plugin.zip'));

  await inDialog(page, async (dialog, closeWith) => {
    await expect(
      dialog.getByText('example/bookmark-view', { exact: true }),
    ).toBeVisible();
    await closeWith('Install');
  });
  await expect(page.getByLabel('Status: active')).toBeVisible();

  // A resource of the class the package names, in the drive root.
  const subject = await page.evaluate(async bookmarkClass => {
    const store = window.store;
    const res = await store.newResource({
      parent: store.getDrive()!,
      isA: bookmarkClass,
      propVals: {
        'https://atomicdata.dev/properties/name': 'Atomic',
        'https://atomicdata.dev/property/url': 'https://atomicdata.dev',
      },
    });
    await res.save();

    return res.subject;
  }, BOOKMARK);

  // The list of views is read when the app starts.
  await page.reload();
  await openSubject(page, subject);

  const frame = page.frameLocator('iframe[title="App"]');
  await expect(frame.getByText(`Default view of ${subject}`)).toBeVisible({
    timeout: 20000,
  });
});
