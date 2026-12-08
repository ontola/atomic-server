import type { Page } from '@playwright/test';
import { test, expect } from './fixtures';
import { enableAIForTesting } from './ai-mock';

const HOST = 'http://ai-init.localhost';

async function hostPage(page: Page) {
  await page.route(`${HOST}/**`, route =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><title>AI init scope</title><link rel="icon" href="data:,">',
    }),
  );
  await page.goto(`${HOST}/app/dev-drive`);
}

test('AI setup seeds the host while opaque frames and blank cleanup stay isolated', async ({
  page,
}) => {
  await enableAIForTesting(page);
  await hostPage(page);
  const settings = () =>
    page.evaluate(() =>
      Object.fromEntries(
        [
          'atomic.ai.enabled',
          'atomic.ai.openrouter-api-key',
          'atomic.ai.defaultChatModel',
          'atomic.ai.setupComplete',
          'atomic.sidebar-panels',
        ].map(key => [key, JSON.parse(localStorage.getItem(key)!)]),
      ),
    );
  const expected = {
    'atomic.ai.enabled': true,
    'atomic.ai.openrouter-api-key': 'test-e2e-key',
    'atomic.ai.defaultChatModel': {
      id: '~google/gemini-flash-latest',
      provider: 'openrouter',
    },
    'atomic.ai.setupComplete': true,
    'atomic.sidebar-panels': ['aichats'],
  };
  expect(await settings()).toEqual(expected);
  await page.evaluate(() => {
    const frame = document.createElement('iframe');
    frame.title = 'Opaque app';
    frame.sandbox = 'allow-scripts';
    frame.srcdoc = '<!doctype html><script>window.__scopeProbe = true</script>';
    document.body.append(frame);
  });
  const element = page.locator('iframe[title="Opaque app"]');
  expect(await element.getAttribute('sandbox')).toBe('allow-scripts');
  const frame = (await (await element.elementHandle())!.contentFrame())!;
  await frame.waitForLoadState();
  expect(
    await frame.evaluate(() => {
      let storageError = '';
      let parentBlocked = false;

      try {
        localStorage.getItem('atomic.ai.enabled');
      } catch (error) {
        storageError = (error as Error).name;
      }

      try {
        void parent.document;
      } catch {
        parentBlocked = true;
      }

      return {
        origin: self.origin,
        storageError,
        parentBlocked,
        scriptsRun: (window as unknown as { __scopeProbe: boolean })
          .__scopeProbe,
      };
    }),
  ).toEqual({
    origin: 'null',
    storageError: 'SecurityError',
    parentBlocked: true,
    scriptsRun: true,
  });
  // The strict diagnostic fixture remains active while unloading the real page.
  await page.goto('about:blank');
  await hostPage(page);
  expect(await settings()).toEqual(expected);
  await page.goto('about:blank');
});

test('AI setup still reports storage failures on the actual host document', async ({
  page,
}) => {
  const scripts: Array<() => void> = [];
  // Capture the real serialized callback, independently of its route mocks.
  await enableAIForTesting({
    route: async () => {},
    addInitScript: async (script: () => void) => {
      scripts.push(script);
    },
  } as unknown as Page);
  expect(scripts).toHaveLength(1);
  await hostPage(page);
  await page.evaluate(() =>
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        throw new DOMException(
          'Controlled host storage failure',
          'SecurityError',
        );
      },
    }),
  );
  await expect(page.evaluate(scripts[0])).rejects.toThrow(
    'Controlled host storage failure',
  );
  await page.goto('about:blank');
});
