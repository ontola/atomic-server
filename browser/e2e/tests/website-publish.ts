import { expect, type Page } from '@playwright/test';

/** Publishes the open website and returns the address its dialog shows. */
export async function publishWebsite(page: Page): Promise<URL> {
  const publish = page.getByRole('button', { name: 'Publish', exact: true });
  await expect(publish).toBeEnabled({ timeout: 30000 });
  await publish.click();
  const dialog = page.getByRole('dialog');
  await expect(
    dialog.getByRole('heading', { name: 'Your website is online' }),
  ).toBeVisible({ timeout: 30000 });
  const link = dialog.getByRole('link', { name: 'Open', exact: true });
  const address = new URL((await link.getAttribute('href'))!);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Online', exact: true }),
  ).toBeEnabled();

  return address;
}
