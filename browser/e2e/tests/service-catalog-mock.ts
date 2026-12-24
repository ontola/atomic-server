import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { testFilePath } from './test-utils';

const P = 'https://atomicdata.dev/integrations/properties/';
const ZIP = readFileSync(testFilePath('view-plugin.zip'));
const INTEGRITY = `sha384-${createHash('sha384').update(ZIP).digest('base64')}`;
const PROXY = 'https://iap-fixture.example';

export const SERVICE_CLASS = 'https://atomicdata.dev/classes/Folder';

/**
 * A catalog whose only entry is the (unlisted, experimental) plugin that
 * connects services, and an integration proxy offering Notion and GitHub
 * Issues.
 */
export async function mockCatalogs(page: Page) {
  await page.route('**/integrations/catalog.json', route =>
    route.fulfill({
      json: [
        {
          'https://atomicdata.dev/properties/isA': [
            'https://atomicdata.dev/integrations/classes/PluginCatalogEntry',
          ],
          'https://atomicdata.dev/properties/shortname': 'view-plugin',
          'https://atomicdata.dev/properties/name': 'View plugin',
          [`${P}enabled`]: true,
          [`${P}experimental`]: true,
          [`${P}listed`]: false,
          [`${P}version`]: '0.1.0',
          [`${P}plugin-package`]: 'packages/view-plugin/0.1.0/view-plugin.zip',
          [`${P}plugin-package-integrity`]: INTEGRITY,
          [`${P}service-class`]: SERVICE_CLASS,
        },
      ],
    }),
  );
  await page.route('**/packages/view-plugin/0.1.0/view-plugin.zip', route =>
    route.fulfill({ body: ZIP, contentType: 'application/zip' }),
  );
  await page.addInitScript(
    ({ appOrigin, proxyOrigin }) => {
      if (window !== window.top || window.location.origin !== appOrigin) return;

      localStorage.setItem('integration-proxy-url', proxyOrigin);
    },
    { appOrigin: new URL(page.url()).origin, proxyOrigin: PROXY },
  );
  await page.route(`${PROXY}/catalog/apps`, route =>
    route.fulfill({
      headers: { 'Access-Control-Allow-Origin': '*' },
      json: {
        version: 1,
        platforms: [
          { id: 'notion', name: 'Notion', description: null },
          {
            id: 'github-issues',
            name: 'GitHub Issues',
            description: 'Track issues in GitHub repositories.',
          },
        ],
      },
    }),
  );
}
