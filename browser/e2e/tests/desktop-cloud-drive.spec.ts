import {
  collections,
  commits,
  core,
  dataBrowser,
  enableLoro,
  LoroLoader,
  notifications,
  server,
} from '@tomic/lib';
import type { Page } from '@playwright/test';
import { managedDriveTest as test, expect } from './deployment-fixtures';
import {
  currentDriveTitle,
  nodeReachableServerUrl,
  openNotifications,
  openTaskInput,
  pretendToBeTheApp,
  SERVER_URL,
  sideBarDriveSwitcher,
  smoke,
  waitForServerConnected,
  waitForSynced,
} from './test-utils';

const embedded = 'http://localhost:9883';
const cloud = 'http://localhost:9897';
const project = 'atomic:cloud-project';
const folder = 'atomic:cloud-folder';
const child = {
  '@id': folder,
  [core.properties.isA]: [dataBrowser.classes.folder],
  [core.properties.parent]: project,
  [core.properties.name]: 'Folder only on the Cloud Server',
};

/** `child` as a server nests it in a list: with its Loro history. */
async function nestedChild(): Promise<Record<string, unknown>> {
  await enableLoro();
  const doc = new LoroLoader.Loro.LoroDoc();
  const properties = doc.getMap('properties');
  const { '@id': _id, ...propVals } = child;
  for (const [property, value] of Object.entries(propVals))
    properties.set(property, value);
  doc.commit();
  const history = Buffer.from(doc.export({ mode: 'snapshot' }));

  return {
    ...child,
    [commits.properties.loroUpdate]: history.toString('base64'),
  };
}

for (const placement of ['enrolled', 'shared', 'shared, disconnected']) {
  const shared = placement !== 'enrolled';

  test(
    `desktop opens a Cloud Server drive (${placement}) after a local miss and returns to the embedded drive`,
    placement === 'enrolled' ? smoke : {},
    async ({ page, browserDiagnostics }) => {
      await waitForSynced(page);
      const { agent, home } = await page.evaluate(() => ({
        agent: window.store.getAgent()!.subject,
        home: window.store.getDrive()!,
      }));
      await pretendToBeTheApp(page);
      // In Dagger the embedded node is an HTTP-only proxy. On a developer
      // machine the real node's socket should stay connected until the switch.
      const proxied = nodeReachableServerUrl(SERVER_URL) !== embedded;
      await page.addInitScript(proxy => {
        // devDrive records an explicit choice of test server. A new desktop
        // install uses the embedded node by default, with no user override.
        localStorage.removeItem('serverUrlExplicit');
        if (proxy) localStorage.setItem('ws-disconnected', '1');
      }, proxied);

      const enrollment = {
        drive_subject: project,
        agent_subject: agent,
        http_origin: cloud,
        status: 'Active',
        resource_count: 3,
      };
      const portal: Record<string, unknown> = {
        '/api/me': { email: 'desktop@example.com' },
        '/api/recovery-secret': {
          agent_subject: agent,
          drive_subject: home,
          wrappers: [],
        },
        '/api/cloud-vault/eligibility': { can_enroll: false },
        '/api/sync-enrollments': placement === 'enrolled' ? [enrollment] : [],
        '/api/drives/catalog': {
          drives: [{ drive_subject: project, drive_name: 'Cloud project' }],
          removed: [],
        },
      };
      await page.route('**/api/**', route => {
        const { pathname, searchParams } = new URL(route.request().url());

        if (pathname === '/api/drives/host') {
          return shared && searchParams.get('drive') === project
            ? route.fulfill({ json: { http_origin: cloud } })
            : route.fulfill({ status: 204 });
        }

        return route.fulfill({ json: portal[pathname] ?? [] });
      });

      // Opening the switcher can cache a missing DID on the embedded node
      // before the account's Cloud Server is selected.
      await page.route(
        `${embedded}/resource?subject=${encodeURIComponent(project)}`,
        route => route.fulfill({ status: 404, body: 'Not found' }),
      );
      browserDiagnostics.expect(
        'error',
        /^Failed to load resource: the server responded with a status of 404 \(Not Found\)$/,
        'Only the Cloud Server knows this drive.',
        1,
        /^http:\/\/localhost:9883\/resource\?subject=atomic%3Acloud-project$/,
        { optional: true },
      );
      browserDiagnostics.expect(
        'error',
        /^atomic:cloud-project .*?: Not found/,
        'The SDK reports the deliberate local 404 once.',
      );

      const nestedFolder = await nestedChild();
      const reads = { root: 0, children: 0, individual: 0 };
      const room = 'atomic:cloud-chat';
      const notice = 'atomic:chat-notification';
      let roomAvailable = false;
      let publicProfile = {};
      await page.route(`${cloud}/**`, route => {
        const url = new URL(route.request().url());
        const subject = url.searchParams.get('subject') ?? url.href;
        const json: Record<string, unknown> = { '@id': subject };

        if (subject === agent) {
          Object.assign(json, publicProfile);
        } else if (subject === project) {
          reads.root++;
          json[core.properties.isA] = [server.classes.drive];
          json[core.properties.parent] = agent;
          json[core.properties.name] = 'Cloud project';
        } else if (subject === folder) {
          reads.individual++;
          Object.assign(json, child);
        } else if (subject === notice) {
          json[core.properties.isA] = [notifications.classes.notification];
          json[core.properties.name] = 'New message in Feedback';
          json[notifications.properties.notificationKind] = 'chat';
          json[notifications.properties.occurredAt] = Date.now();
          json[notifications.properties.readAt] = Date.now();
          json[dataBrowser.properties.about] = room;
        } else if (subject === room && roomAvailable) {
          json[core.properties.isA] = [dataBrowser.classes.chatroom];
          json[core.properties.name] = 'Feedback';
          json[core.properties.parent] = project;
        } else if (url.pathname === '/query') {
          const children =
            url.searchParams.get('property') === core.properties.parent &&
            url.searchParams.get('value') === project;
          if (children) reads.children++;
          const nested = url.searchParams.get('include_nested') === 'true';
          json[core.properties.isA] = [collections.classes.collection];
          json[collections.properties.members] = children
            ? [nested ? nestedFolder : folder]
            : [];
          json[collections.properties.totalMembers] = children ? 1 : 0;
        }

        return route.fulfill({ contentType: 'application/ad+json', json });
      });

      // Hold the cloud handshake open. The root and nested children must
      // render over HTTP without waiting for the socket to authenticate.
      await page.routeWebSocket(`${cloud.replace('http', 'ws')}/ws`, () => {});
      await page.reload();
      await expect(currentDriveTitle(page)).toHaveText('Dev drive', {
        timeout: 15_000,
      });
      expect(await page.evaluate(() => !!window.store.getClientDb())).toBe(
        false,
      );
      const main = page.getByRole('main');
      const tasks = page.getByTestId('tasks-open-page');
      const current = main.getByTestId('active-task-timer');
      const title = 'Review the draft';
      const intervalWrites: string[] = [];

      if (shared) {
        // The Dagger proxy is HTTP only. Allow normal commits against it.
        if (proxied)
          await page.evaluate(() => window.store.setServerConnected(true));
        else await waitForServerConnected(page);

        await tasks.click();
        // The quick-add form can mount before the first assignment query
        // settles. A refresh during Enter can replace the draft input.
        await expect(
          main.getByText('No open tasks assigned to you', { exact: true }),
        ).toBeVisible();
        const input = await openTaskInput(main);
        await input.fill(title);
        await input.press('Enter');
        const task = main.getByTestId('issue-row').filter({ hasText: title });
        await task.getByRole('button', { name: 'Start task timer' }).click();
        await expect(current).toContainText(title, { timeout: 45_000 });
        await expect(current).toHaveAttribute('data-paused', 'false');
        await waitForSynced(page);
        // The connected Cloud Server also knows this test agent's public
        // profile, including its already published messaging keys.
        publicProfile = await page.evaluate(() =>
          window.store.readServerSnapshot(window.store.getAgent()!.subject!),
        );
        const interval = await page.evaluate(() =>
          sessionStorage.getItem('atomic.taskTimer.localInterval'),
        );
        if (!interval) throw new Error('Missing private time interval');

        await page.route('**/commit', route => {
          const request = route.request();
          if (request.method() !== 'POST') return route.fallback();
          const origin = new URL(request.url()).origin;
          const subject = request.postDataJSON()[commits.properties.subject];
          if (subject !== interval) return route.fallback();

          intervalWrites.push(origin);
          if (origin === cloud)
            return route.fulfill({
              status: 400,
              body: "Commit's Loro update depends on ops the server does not have — the update was parked as pending.",
            });

          return route.fallback();
        });
      }

      const localMiss = await page.evaluate(async did => {
        const resource = await window.store.fetchResourceFromServer(did, {
          noWebSocket: true,
        });

        return !!resource.error;
      }, project);
      expect(localMiss).toBe(true);

      await sideBarDriveSwitcher(page).click();
      const menu = page.getByRole('menu');
      const remote = menu.getByRole('menuitem', { name: /Cloud project/ });
      await expect(remote).toBeVisible();
      expect(await page.evaluate(() => window.store.getServerUrl())).toBe(
        embedded,
      );
      await remote.click();
      await expect(main).toHaveAttribute('about', project);
      await expect(
        main.getByText('Folder only on the Cloud Server').first(),
      ).toBeVisible();
      expect(reads.root).toBe(1);
      // The sidebar and drive page can ask for different page sizes.
      expect(reads.children).toBeGreaterThan(0);
      expect(reads.children).toBeLessThanOrEqual(2);
      expect(reads.individual).toBe(0);

      // A restart forgets the in-memory node. Restore the selected drive
      // from its DID even when the switcher was never opened this session.
      if (placement === 'enrolled') {
        await page.reload();
        await expect(
          main.getByText('Folder only on the Cloud Server').first(),
        ).toBeVisible();
        expect(await page.evaluate(() => window.store.getServerUrl())).toBe(
          cloud,
        );

        // Simulate an inbox arrival before the socket is ready. A click
        // must refresh the room, not render a cached empty handle.
        await openNotifications(page);
        await page.evaluate(async id => {
          const store = window.store;
          const item = await store.fetchResourceFromServer(id, {
            noWebSocket: true,
          });
          await store.notifyResourceManuallyCreated(item);
        }, notice);
        const row = main.getByRole('button', {
          name: /New message in Feedback/,
        });
        await row.click();
        await expect(page.getByText(/This item was not found/)).toBeVisible();
        await expect(row).toBeVisible();
        roomAvailable = true;
        await row.click();
        await expect(main).toHaveAttribute('about', room);
        await expect(main).toContainText('Feedback');
        await expect(page.getByText(/This item was not found/)).toBeHidden();
      } else {
        // The global timer follows us to the shared drive. Its interval
        // belongs to the embedded private drive, even while we are here.
        if (placement === 'shared') {
          // Simulate a connected HTTP-only cloud node. The other case keeps
          // its unacknowledged socket and cannot commit to the cloud at all.
          await page.evaluate(() => {
            window.store.getDefaultWebSocket()?.close();
            window.store.setServerConnected(true);
          });
        }

        await tasks.click();
        await expect(current).toContainText(title);
        expect(await page.evaluate(() => window.store.getServerUrl())).toBe(
          cloud,
        );
        await current.getByRole('button', { name: 'Pause task timer' }).click();
        await expect.poll(() => intervalWrites).toEqual([embedded]);
        await waitForSynced(page);
        expect(intervalWrites).toEqual([embedded]);
        expect(await page.evaluate(() => window.store.getServerUrl())).toBe(
          cloud,
        );
      }

      await sideBarDriveSwitcher(page).click();
      await menu.getByRole('menuitem', { name: /Dev drive/ }).click();
      await expect(main).toHaveAttribute('about', home);
      await expect(currentDriveTitle(page)).toHaveText('Dev drive');
      expect(await page.evaluate(() => window.store.getServerUrl())).toBe(
        embedded,
      );

      if (shared) {
        // A fresh read must see the end time, not just the optimistic UI.
        if (proxied) {
          // As above, the HTTP-only proxy stands in for a connected node.
          // The timer looks up its log at startup, so mark the new store
          // connected as soon as it exists, before its first query.
          await page.addInitScript(() => {
            let store: typeof window.store;
            Object.defineProperty(window, 'store', {
              configurable: true,
              get: () => store,
              set(value: typeof window.store) {
                store = value;
                value.setServerConnected(true);
              },
            });
          });
        }

        await page.reload();
        await expect(currentDriveTitle(page)).toHaveText('Dev drive');
        await tasks.click();
        await expect(current).toContainText(title);
        await expect(current).toHaveAttribute('data-paused', 'true');
      }
    },
  );
}

async function preparePrivateHome(page: Page, httpOnly = false) {
  const { home, agent } = await page.evaluate(
    async ({ isA, name }) => {
      const store = window.store;
      const parent = await store.privateDriveSubject();
      const item = await store.newResource({
        parent,
        isA,
        propVals: { [name]: 'Folder on this device' },
      });
      await item.save();

      return { home: parent, agent: store.getAgent()!.subject };
    },
    { isA: dataBrowser.classes.folder, name: core.properties.name },
  );
  await waitForSynced(page);
  await pretendToBeTheApp(page);
  await page.addInitScript(
    disableSocket => {
      localStorage.removeItem('serverUrlExplicit');
      if (disableSocket) localStorage.setItem('ws-disconnected', '1');

      // Polling the settled page missed errors which disappeared on their own.
      const observer = new MutationObserver(() => {
        const error = document.body?.innerText.match(
          /WebSocket closed by client|Resource with error|Stale replica|(?:drive|page) could not be|isn't on this device yet|The server did not answer|Could not reach|Restore from Cloud Vault|not retrying until/i,
        );

        if (error) {
          document.documentElement.dataset.startupError = error[0];
          observer.disconnect();
        }
      });
      observer.observe(document, {
        subtree: true,
        childList: true,
        characterData: true,
      });
    },
    httpOnly || nodeReachableServerUrl(SERVER_URL) !== embedded,
  );
  await page.route('**/api/recovery-secret', route =>
    route.fulfill({
      json: { agent_subject: agent, drive_subject: home, wrappers: [] },
    }),
  );

  return home;
}

async function expectPrivateHome(page: Page, home: string) {
  await expect(currentDriveTitle(page)).toHaveText('Dev drive', {
    timeout: 15_000,
  });
  const main = page.getByRole('main');
  await expect(main).toHaveAttribute('about', home);
  await expect(main.getByText('Folder on this device').first()).toBeVisible();
  expect(await page.evaluate(() => window.store.getServerUrl())).toBe(embedded);
  await expect(main.getByTestId('drive-hosting-tag')).toHaveText(
    'On this device',
  );
  await expect(page.locator('html')).not.toHaveAttribute(
    'data-startup-error',
    /./,
  );
}

test('desktop keeps a slow private home on the embedded node throughout startup', async ({
  page,
}) => {
  const home = await preparePrivateHome(page);

  const localRead = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const unexpected: string[] = [];
  await page.route(
    `${embedded}/resource?subject=${encodeURIComponent(home)}`,
    async route => {
      localRead.resolve();
      await release.promise;

      // Preserve the embedded node proxy on CI.
      return route.fallback();
    },
  );
  await page.route('**/api/me', async route => {
    await localRead.promise;

    return route.fulfill({ json: { email: 'desktop@example.com' } });
  });
  // The account owns no Cloud Server. A directory can still name an old
  // replica, but a pending read is not evidence that the home is missing.
  await page.route('**/api/drives/host?*', route => {
    unexpected.push(route.request().url());

    return route.fulfill({ json: { http_origin: cloud } });
  });
  await page.route(`${cloud}/**`, route => {
    unexpected.push(route.request().url());

    return route.fulfill({
      contentType: 'application/ad+json',
      json: {
        '@id': home,
        [core.properties.isA]: [server.classes.drive],
        [core.properties.name]: 'Stale replica',
      },
    });
  });
  await page.routeWebSocket(`${cloud.replace('http', 'ws')}/ws`, socket => {
    unexpected.push(socket.url());
  });

  // Let the empty enrollment result reach the app before the drive arrives.
  const enrolled = page.waitForResponse('**/api/sync-enrollments');

  try {
    await page.reload({ waitUntil: 'commit' });
    await (await enrolled).finished();
    await page.evaluate(
      () => new Promise<number>(resolve => requestAnimationFrame(resolve)),
    );
  } finally {
    localRead.resolve();
    release.resolve();
  }

  await expectPrivateHome(page, home);
  expect(unexpected).toEqual([]);
});

test(
  'desktop opens a private home without flashing an error when the embedded node starts late',
  smoke,
  async ({ page, browserDiagnostics }) => {
    // Keep the socket disconnected. A reconnect would clear the HTTP
    // backoff and could hide the startup race even before the fix.
    const home = await preparePrivateHome(page, true);
    await page.route('**/api/me', route =>
      route.fulfill({ json: { email: 'desktop@example.com' } }),
    );
    let listening = false;
    let refused = 0;
    let homeReads = 0;
    const nodeRead =
      /^http:\/\/localhost:9883\/(?:server|health|resource)(?:\?|$)/;
    browserDiagnostics.expect(
      'error',
      /^Failed to load resource: net::ERR_CONNECTION_REFUSED$/,
      'The embedded node has not yet started listening.',
      6,
      nodeRead,
      { optional: true },
    );
    await page.route(nodeRead, route => {
      if (!listening) {
        refused++;

        return route.abort('connectionrefused');
      }

      const url = new URL(route.request().url());
      if (url.searchParams.get('subject') === home) homeReads++;

      return route.fallback();
    });

    // Make a real fetch reject before the node is available. Holding the
    // request open instead would never exercise the per-origin backoff.
    const failure = page.waitForEvent('requestfailed', request =>
      nodeRead.test(request.url()),
    );
    await page.reload({ waitUntil: 'commit' });
    await failure;
    await page.evaluate(
      () => new Promise<number>(resolve => requestAnimationFrame(resolve)),
    );
    listening = true;

    await expectPrivateHome(page, home);
    expect(refused).toBeGreaterThan(0);
    expect(refused).toBeLessThanOrEqual(6);
    expect(homeReads).toBeGreaterThan(0);
    expect(homeReads).toBeLessThanOrEqual(2);
  },
);

test('desktop says it is waiting instead of showing an empty drive until its node connects', async ({
  page,
  browserDiagnostics,
}) => {
  const home = await preparePrivateHome(page, true);
  await page.route('**/api/me', route =>
    route.fulfill({ json: { email: 'desktop@example.com' } }),
  );
  let answering = false;
  const queries = /^http:\/\/localhost:9883\/query\?/;
  browserDiagnostics.expect(
    'error',
    /^Failed to load resource: net::ERR_CONNECTION_REFUSED$/,
    'The embedded node does not answer yet.',
    20,
    queries,
    { optional: true },
  );
  browserDiagnostics.expect(
    'warning',
    /^\[atomic\] (?:http:\/\/localhost:9883|null) is unreachable;/,
    'The store reports the silent node once, by URL and by DID.',
    2,
    undefined,
    { optional: true },
  );
  await page.route(queries, route =>
    answering ? route.fallback() : route.abort('connectionrefused'),
  );
  await page.reload();

  const main = page.getByRole('main');
  await expect(main).toHaveAttribute('about', home);
  await expect(main.getByText('Waiting for the server.')).toBeVisible({
    timeout: 15_000,
  });
  // Longer than an empty drive takes to offer its starters.
  await page.waitForTimeout(1_000);
  await expect(main.getByText('Waiting for the server.')).toBeVisible();
  await expect(main.getByLabel('Start this drive')).toHaveCount(0);

  answering = true;
  await page.evaluate(() => window.store.setServerConnected(true));
  await expect(main.getByText('Folder on this device').first()).toBeVisible();
  await expect(main.getByText('Waiting for the server.')).toHaveCount(0);
});
