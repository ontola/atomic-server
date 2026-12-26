import {
  expect,
  type APIRequestContext,
  type APIResponse,
  type Page,
} from '@playwright/test';
import { nodeReachableServerUrl } from './test-utils';

/**
 * Asks the server for a published website by its Host header. Node does not
 * resolve `*.sites.localhost`, and in CI the server is on another machine.
 */
export function getPublished(
  request: APIRequestContext,
  address: URL,
): Promise<APIResponse> {
  const server = process.env.ATOMIC_SERVICE_URL
    ? nodeReachableServerUrl(address.href)
    : `http://127.0.0.1:${address.port}`;

  return request.get(server, { headers: { Host: address.host } });
}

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
