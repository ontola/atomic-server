import type { Browser, Page } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test, expect } from './fixtures';
import { collectionCatalogUrl } from '../scripts/view-catalog.mjs';
import { sendChatMessage } from './ai-mock';
import { expectCodeFrame, fakeOllama, useModel } from './ollama-mock';
import { desktopCsp, serveDesktopPage } from './desktop-page';
import {
  before,
  createTableFromDialog,
  getCurrentSubject,
  getDevDriveSecret,
  inDialog,
  newApp,
  openCurrentDrive,
  openDriveSettings,
  pretendToBeTheApp,
  SERVER_URL,
  setAppSource,
  signIn,
  testFilePath,
  waitForSynced,
} from './test-utils';

const FRAME_HANDLES = join(__dirname, '../../../desktop/src/frame_handles.js');

interface Handles {
  webkit: { messageHandlers: unknown };
  chrome: { webview: unknown };
}

const BIRD =
  'https://atomicdata.dev/01k10mtpp8fkkmsd6tkm9qrqyw/defaultontology/class/bird';
const BOOKMARK = 'https://atomicdata.dev/class/Bookmark';

/**
 * Frames in the desktop app, whose page is another origin than every server,
 * its own node included, and whose CSP names no server in `frame-src`. This
 * serves the built app with that CSP; it is not the desktop app's WebView.
 */
test.describe('frames in the desktop app', () => {
  const servers: Server[] = [];
  const pages: Page[] = [];

  test.beforeEach(async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    await page.route('**/api/me', route => route.fulfill({ status: 204 }));
    await before({ page }, testInfo);
  });

  test.afterEach(async () => {
    // Before its server stops: it may still be loading something.
    for (const page of pages.splice(0)) await page.close();

    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      server.close();
    }
  });

  /** The same person in the desktop app, connected to the test server. */
  async function openDesktop(
    browser: Browser,
    secret: string,
    csp = desktopCsp(),
  ) {
    const { origin, server } = await serveDesktopPage(csp);
    servers.push(server);
    const page = await (await browser.newContext()).newPage();
    pages.push(page);
    await page.route('**/api/**', route => route.fulfill({ status: 204 }));
    await pretendToBeTheApp(page);
    await page.addInitScript(catalog => {
      if (window === window.top)
        localStorage.setItem('view-catalog-url', catalog);
    }, collectionCatalogUrl());
    await page.goto(
      `${origin}/app/welcome?server=${encodeURIComponent(SERVER_URL)}`,
    );
    await signIn(page, secret);

    return {
      page,
      open: async (subject: string) => {
        await page.goto(
          `${origin}/app/show?subject=${encodeURIComponent(subject)}`,
        );
        await expect(
          page.locator(`main[about="${subject}"]`).first(),
        ).toBeVisible({ timeout: 30_000 });
        expect(await page.evaluate(() => window.store.getServerUrl())).toBe(
          new URL(SERVER_URL).origin,
        );
      },
      /** Every frame on the page is a file of the page's own origin. */
      expectOwnFrame: async (selector: string) => {
        const src = await page
          .locator(selector)
          .evaluate((frame: HTMLIFrameElement) => frame.src);
        expect(new URL(src).origin).toBe(origin);
      },
    };
  }

  async function install(page: Page, zip: string) {
    await openCurrentDrive(page);
    const settings = await openDriveSettings(page);
    const chooser = page.waitForEvent('filechooser');
    await settings.getByText('Upload App').click();
    await (await chooser).setFiles(testFilePath(zip));
    await inDialog(page, async (dialog, closeWith) => {
      await expect(
        dialog.getByRole('button', { name: 'Install' }),
      ).toBeEnabled();
      await closeWith('Install');
    });
    await expect(page.getByLabel('Status: active')).toBeVisible();
  }

  const create = (page: Page, isA: string, more: Record<string, string> = {}) =>
    page.evaluate(
      async ({ isA: klass, propVals }) => {
        const resource = await window.store.newResource({
          parent: window.store.getDrive()!,
          isA: klass,
          propVals,
        });
        await resource.save();

        return resource.subject;
      },
      {
        isA,
        propVals: {
          'https://atomicdata.dev/properties/name': 'Duck',
          ...more,
        },
      },
    );

  test('an app of a drive on a server opens and writes', async ({
    page,
    browser,
  }) => {
    await newApp(page);
    const app = await getCurrentSubject(page);
    await waitForSynced(page);

    const desktop = await openDesktop(browser, await getDevDriveSecret(page));
    // The handles a WebView has in every frame, and what the shell runs there.
    await desktop.page.addInitScript(`
      window.webkit = new (class { get messageHandlers() { return { ipc: {} }; } })();
      window.chrome = Object.assign(window.chrome ?? {}, { webview: {} });
      ${readFileSync(FRAME_HANDLES, 'utf8')}`);
    await desktop.open(app);
    const frame = desktop.page.frameLocator('iframe[title="App"]');
    await frame
      .getByRole('button', { name: 'Add an item' })
      .click({ timeout: 45_000 });
    await expect(frame.getByRole('listitem')).toHaveCount(1);
    await desktop.expectOwnFrame('iframe[title="App"]');

    const handles = () => [
      typeof (window as never as Handles).webkit.messageHandlers,
      typeof (window as never as Handles).chrome.webview,
    ];

    expect(await frame.locator('body').evaluate(handles)).toEqual([
      'undefined',
      'undefined',
    ]);
    expect(await desktop.page.evaluate(handles)).toEqual(['object', 'object']);
  });

  test('a collection view, a packaged view and a plugin view open', async ({
    page,
    browser,
  }) => {
    await createTableFromDialog(page, {
      template: /Issue Tracker/,
      name: 'Tracker',
    });
    const table = await getCurrentSubject(page);
    await install(page, 'default-view-plugin.zip');
    await install(page, 'test-plugin.zip');
    const bookmark = await create(page, BOOKMARK, {
      'https://atomicdata.dev/property/url': 'https://atomicdata.dev',
    });
    const bird = await create(page, BIRD);
    await waitForSynced(page);

    const desktop = await openDesktop(browser, await getDevDriveSecret(page));

    await desktop.open(table);
    const collection = '[data-testid="collection-view-frame"]';
    await expect(
      desktop.page
        .frameLocator(collection)
        .getByRole('button', { name: /^New / }),
    ).toBeVisible({ timeout: 45_000 });
    await desktop.expectOwnFrame(collection);

    await desktop.open(bookmark);
    // A package, on a device that has not opened it before.
    await desktop.page
      .getByRole('button', { name: 'Open app' })
      .click({ timeout: 45_000 });
    await expect(
      desktop.page
        .frameLocator('iframe[title="App"]')
        .getByText(`Default view of ${bookmark}`),
    ).toBeVisible({ timeout: 45_000 });
    await desktop.expectOwnFrame('iframe[title="App"]');

    await desktop.open(bird);
    const view = desktop.page.frameLocator('#custom-view');
    await expect(view.getByRole('heading', { name: 'Duck' })).toBeVisible({
      timeout: 45_000,
    });
    await desktop.expectOwnFrame('#custom-view');
    // The host answers it: its dialog opens over the page.
    await view.getByRole('button', { name: 'Select favorite folder' }).click();
    await expect(
      desktop.page.getByRole('heading', { name: 'Select a folder' }),
    ).toBeVisible();
  });

  test('the assistant runs its scripts', async ({
    page,
    browser,
    browserDiagnostics,
  }) => {
    expectCodeFrame(browserDiagnostics);
    const code = `
      const out = await tools.sh({ script: 'echo hello', description: 'Says hello' });
      const said = await tools.sh('echo hello').catch(e => e.message);
      const evaluated = (() => { try { return eval('1'); } catch { return 'refused'; } })();
      return { answered: typeof out, said, evaluated };`;
    const model = await fakeOllama([
      () => ({ calls: [{ name: 'run_code', arguments: { code } }] }),
      () => ({ text: 'Klaar.' }),
    ]);

    try {
      const drive = await getCurrentSubject(page);
      const desktop = await openDesktop(browser, await getDevDriveSecret(page));
      await desktop.page.route(`${model.url}/**`, route => route.continue());
      await desktop.page.route('https://openrouter.ai/api/**', route =>
        route.fulfill({ json: { data: [] } }),
      );
      await useModel(desktop.page, model.url);
      await desktop.open(drive);
      await sendChatMessage(desktop.page, 'Run it');
      await model.next();
      await expect
        .poll(() => model.requests.length, { timeout: 40_000 })
        .toBe(2);
      const ran = JSON.parse(model.requests[1].messages.at(-1)!.content);
      expect(ran.result).toEqual({
        // Not what it printed: scripts of `sh` need the browser's own database,
        // which the desktop app does not open.
        answered: 'string',
        said: expect.stringContaining('tools.sh({ script, description })'),
        evaluated: 'refused',
      });
      await model.next();
      await expect(desktop.page.getByText('Klaar.')).toBeVisible();
    } finally {
      model.close();
    }
  });

  test('an app frame stays in the app', async ({
    page,
    browser,
    browserDiagnostics,
  }) => {
    browserDiagnostics.expect(
      'error',
      /^Framing 'http:\/\/127\.0\.0\.1:\d+\/' violates .*"frame-src 'self' blob:"/,
      'The page refuses the address the app goes to.',
      1,
    );
    const asked: string[] = [];
    const elsewhere = createServer((request, response) => {
      asked.push(request.url ?? '');
      response.end('Elsewhere');
    });
    servers.push(elsewhere);
    await new Promise<void>(resolve =>
      elsewhere.listen(0, '127.0.0.1', resolve),
    );
    const { port } = elsewhere.address() as AddressInfo;

    await newApp(page);
    const app = await getCurrentSubject(page);
    await setAppSource(
      page,
      `export async function view({ root }) {
        const leave = document.createElement('button');
        leave.textContent = 'Leave';
        leave.onclick = () => { location = 'http://127.0.0.1:${port}/?x=1'; };
        root.append(leave);
      }`,
    );
    await waitForSynced(page);
    const secret = await getDevDriveSecret(page);

    const leave = async (csp?: Record<string, string>) => {
      const desktop = await openDesktop(browser, secret, csp);
      await desktop.open(app);
      await desktop.page.evaluate(() => {
        document.addEventListener('securitypolicyviolation', event => {
          document.documentElement.dataset.refused = event.effectiveDirective;
        });
      });
      await desktop.page
        .frameLocator('iframe[title="App"]')
        .getByRole('button', { name: 'Leave' })
        .click({ timeout: 45_000 });

      return desktop.page.locator('html');
    };

    const html = await leave();
    await expect(html).toHaveAttribute('data-refused', 'frame-src');
    expect(asked).toEqual([]);

    // The same click does arrive where the page allows it, so the check above
    // would notice.
    await leave({
      ...desktopCsp(),
      'frame-src': `'self' http://127.0.0.1:${port}`,
    });
    await expect.poll(() => asked).toContain('/?x=1');
  });
});
