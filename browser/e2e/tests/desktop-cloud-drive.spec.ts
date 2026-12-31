import {
  collections,
  commits,
  core,
  dataBrowser,
  enableLoro,
  LoroLoader,
  notifications,
  server,
  taskSchema,
  toLegacyScheme,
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

type Json = Record<string, string | string[]>;

/** A resource as a server nests it in a list: with its Loro history. */
async function withHistory(resource: Json): Promise<Record<string, unknown>> {
  await enableLoro();
  const doc = new LoroLoader.Loro.LoroDoc();
  const properties = doc.getMap('properties');
  const { '@id': _id, ...propVals } = resource;
  for (const [property, value] of Object.entries(propVals))
    properties.set(property, value);
  doc.commit();
  const history = Buffer.from(doc.export({ mode: 'snapshot' }));

  return {
    ...resource,
    [commits.properties.loroUpdate]: history.toString('base64'),
  };
}

/** An account that knows more drives than this device holds. */
async function mockAccount(
  page: Page,
  { agent, home }: { agent?: string; home: string },
  catalog: { drive_subject: string; drive_name: string }[],
  enrollments: object[] = [],
) {
  const portal: Record<string, unknown> = {
    '/api/me': { email: 'desktop@example.com' },
    '/api/recovery-secret': {
      agent_subject: agent,
      drive_subject: home,
      wrappers: [],
    },
    '/api/agent-link': null,
    '/api/cloud-vault/eligibility': { can_enroll: false },
    '/api/sync-enrollments': enrollments,
  };
  const removed: string[] = [];
  await page.route('**/api/**', route => {
    const { pathname } = new URL(route.request().url());

    if (pathname === '/api/drives/catalog')
      return route.fulfill({
        json: {
          drives: catalog.filter(d => !removed.includes(d.drive_subject)),
          removed,
        },
      });

    if (pathname === '/api/drives/remove') {
      const body = route.request().postDataJSON();
      expect(body.forget_only).toBe(true);
      removed.push(body.drive_subject);

      return route.fulfill({ status: 204 });
    }

    return pathname === '/api/drives/host'
      ? route.fulfill({ status: 204 })
      : route.fulfill({ json: pathname in portal ? portal[pathname] : [] });
  });
}

/** Stand in for a connected node whose socket the test cannot open: mark each
 * new store connected as soon as it exists, before its first query. */
async function connectOverHttp(page: Page) {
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
      await mockAccount(
        page,
        { agent, home },
        [{ drive_subject: project, drive_name: 'Cloud project' }],
        placement === 'enrolled' ? [enrollment] : [],
      );
      await page.route('**/api/drives/host?*', route =>
        shared &&
        new URL(route.request().url()).searchParams.get('drive') === project
          ? route.fulfill({ json: { http_origin: cloud } })
          : route.fulfill({ status: 204 }),
      );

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

      const nestedFolder = await withHistory(child);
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
        // The first task looks for the standard task table before it makes one.
        // Over a socket the answer that there is none logs nothing.
        browserDiagnostics.expect(
          'error',
          /^Failed to load resource: the server responded with a status of 404 \(Not Found\)$/,
          'The node on this device is asked for the task table.',
          1,
          /^http:\/\/localhost:9883\/resource\?subject=atomic%3Aslot%3A[0-9a-f]{64}$/,
          { optional: true },
        );
        browserDiagnostics.expect(
          'error',
          /^atomic:slot:[0-9a-f]{64} .*?not found/,
          'The SDK reports that 404 once.',
          1,
          undefined,
          { optional: true },
        );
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
      // Once to open it, and once more before the copy on this device is
      // merged with the Cloud Server.
      expect(reads.root).toBeGreaterThan(0);
      expect(reads.root).toBeLessThanOrEqual(2);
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
        browserDiagnostics.expect(
          'error',
          /^Failed to load resource: the server responded with a status of 404 \(Not Found\)$/,
          'The node on this device is asked too, and does not have the room.',
          1,
          /^http:\/\/localhost:9883\/resource\?subject=atomic%3Acloud-chat$/,
        );
        browserDiagnostics.expect(
          'error',
          /^atomic:cloud-chat .*?not found/,
          'The SDK reports that 404 once.',
        );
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
        // The timer looks up its log at startup, before its first query.
        if (proxied) await connectOverHttp(page);

        await page.reload();
        await expect(currentDriveTitle(page)).toHaveText('Dev drive');
        await tasks.click();
        await expect(current).toContainText(title);
        await expect(current).toHaveAttribute('data-paused', 'true');
      }
    },
  );
}

test('desktop My tasks reads a drive from its own server and names one it cannot read', async ({
  page,
  browserDiagnostics,
}) => {
  const missing = 'atomic:garden-project';
  const missingTask = 'atomic:garden-task';
  const cloudTask = 'atomic:cloud-task';
  // A second drive on this device, on the real embedded node.
  const shed = await page.evaluate(
    async ({ assignees, name }) => {
      const store = window.store;
      const root = await store.createDrive('Shed', { personal: false });
      const row = await store.newResource({
        parent: root.subject,
        propVals: {
          [name]: 'Fix the roof',
          [assignees]: [store.getAgent()!.subject!],
        },
      });
      await row.save();

      return { drive: root.subject, task: row.subject };
    },
    {
      assignees: taskSchema.properties.assignees,
      name: core.properties.name,
    },
  );
  await waitForSynced(page);
  const { agent, home } = await page.evaluate(() => ({
    agent: window.store.getAgent()!.subject!,
    home: window.store.getDrive()!,
  }));
  const task = (id: string, drive: string, name: string) => ({
    '@id': id,
    [core.properties.parent]: drive,
    'https://atomicdata.dev/properties/drive': drive,
    [core.properties.name]: name,
    [taskSchema.properties.assignees]: [agent],
  });
  const drive = (id: string, name: string) => ({
    '@id': id,
    [core.properties.isA]: [server.classes.drive],
    [core.properties.parent]: agent,
    [core.properties.name]: name,
  });

  /** A node that holds one drive with one assigned task. */
  const node = async (root: Json, row: Json) => {
    const nestedRow = await withHistory(row);

    return (url: URL) => {
      const { searchParams: query } = url;
      const subject = query.get('subject') ?? url.href;

      if (url.pathname !== '/query')
        return [root, row].find(r => r['@id'] === subject);

      const found =
        query.get('drive') === root['@id'] &&
        query.get('property') === taskSchema.properties.assignees;
      const member =
        query.get('include_nested') === 'true' ? nestedRow : row['@id'];

      return {
        '@id': subject,
        [core.properties.isA]: [collections.classes.collection],
        [collections.properties.members]: found ? [member] : [],
        [collections.properties.totalMembers]: found ? 1 : 0,
      };
    };
  };

  await pretendToBeTheApp(page);
  await page.addInitScript(() => {
    localStorage.removeItem('serverUrlExplicit');
    localStorage.setItem('ws-disconnected', '1');
  });
  await connectOverHttp(page);

  // Until it is restored, the real embedded node answers for the drive: it
  // refuses the root, but answers a query about it with an empty list.
  const restoredNode = await node(
    drive(missing, 'Garden project'),
    task(missingTask, missing, 'Water the plants'),
  );
  let restored = false;
  await page.route(`${embedded}/**`, route => {
    const url = new URL(route.request().url());
    const about = [
      url.searchParams.get('subject'),
      url.searchParams.get('drive'),
    ];
    const json =
      restored && about.some(id => id === missing || id === missingTask)
        ? restoredNode(url)
        : undefined;

    return json
      ? route.fulfill({ contentType: 'application/ad+json', json })
      : route.fallback();
  });

  // The app looks again for each drive on every load and in every drive list.
  browserDiagnostics.expect(
    'error',
    /^Failed to load resource: the server responded with a status of 404 \(Not Found\)$/,
    'Neither node holds every drive.',
    40,
    /^http:\/\/localhost:(9883|9897)\/resource\?subject=atomic%3A/,
    { optional: true },
  );
  browserDiagnostics.expect(
    'error',
    /^atomic:\S+ .*(not found locally|Not found)/,
    'The SDK reports each of those misses.',
    40,
    undefined,
    { optional: true },
  );

  const catalog = [{ drive_subject: missing, drive_name: 'Garden project' }];
  await mockAccount(page, { agent, home }, catalog);
  await page.reload();
  await expect(currentDriveTitle(page)).toHaveText('Dev drive');

  const main = page.getByRole('main');
  const notice = main.getByTestId('drive-load-notice');
  const row = (name: string) =>
    main.getByTestId('issue-row').filter({ hasText: name });

  const openAllTasks = async () => {
    await page.getByTestId('tasks-open-page').click();
    await main.getByRole('button', { name: 'All drives' }).click();
  };

  await test.step('names the drive that no node has', async () => {
    await openAllTasks();
    await expect(notice).toContainText(
      'Couldn’t load tasks from Garden project',
    );
    await expect(notice).toContainText('This drive isn’t on this device yet');
    await expect(notice.getByRole('button', { name: 'Retry' })).toBeEnabled();
    await expect(main.getByText('No open tasks assigned to you')).toBeHidden();
  });

  const commitsTo: [string, string][] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (request.method() !== 'POST' || url.pathname !== '/commit') return;
    const subject = request.postDataJSON()[commits.properties.subject];
    if (subject === cloudTask || subject === shed.task)
      commitsTo.push([subject, url.origin]);
  });

  await test.step('after a restart asks the Cloud Server for a drive that was never opened, signed', async () => {
    const cloudNode = await node(
      drive(project, 'Cloud project'),
      task(cloudTask, project, 'Order the signs'),
    );
    const agents: (string | undefined)[] = [];
    // The Cloud Server knows this person's public profile too.
    const profile = await page.evaluate(
      id => window.store.readServerSnapshot(id),
      agent,
    );
    await page.route(`${cloud}/**`, route => {
      const request = route.request();
      const url = new URL(request.url());

      if (
        url.pathname === '/query' &&
        url.searchParams.get('property') === taskSchema.properties.assignees
      ) {
        const headers = request.headers();
        agents.push(headers['x-atomic-signature'] && headers['x-atomic-agent']);
      }

      const subject = url.searchParams.get('subject');
      const json =
        url.pathname === '/commit'
          ? { ...request.postDataJSON(), '@id': 'did:ad:commit:accepted' }
          : subject === missing || subject === shed.drive
            ? undefined
            : (cloudNode(url) ?? {
                '@id': subject ?? url.href,
                ...(subject === agent && profile),
              });

      // Requests to a server that does not say its version go out unsigned.
      return route.fulfill({
        status: json ? 200 : 404,
        headers: {
          'access-control-allow-origin': '*',
          'access-control-expose-headers': '*',
          'x-atomic-server-version': '0.42.2',
        },
        contentType: 'application/ad+json',
        ...(json ? { json } : { body: 'Not found' }),
      });
    });
    await page.routeWebSocket(`${cloud.replace('http', 'ws')}/ws`, () => {});
    catalog.push(
      { drive_subject: project, drive_name: 'Cloud project' },
      { drive_subject: shed.drive, drive_name: 'Shed' },
    );
    await mockAccount(page, { agent, home }, catalog, [
      {
        drive_subject: project,
        agent_subject: agent,
        http_origin: cloud,
        status: 'Active',
        resource_count: 2,
      },
    ]);
    await page.reload();
    await expect(currentDriveTitle(page)).toHaveText('Dev drive');
    await openAllTasks();
    await expect(row('Order the signs')).toBeVisible();
    await expect(row('Fix the roof')).toBeVisible();
    await expect(notice).toContainText('Garden project');
    await expect(notice).not.toContainText('Cloud project');
    expect(await page.evaluate(() => window.store.getServerUrl())).toBe(
      embedded,
    );
    expect(agents.length).toBeGreaterThan(0);
    expect(new Set(agents)).toEqual(new Set([toLegacyScheme(agent)]));
  });

  await test.step('sends a check to the Cloud Server of its drive', async () => {
    await row('Order the signs').getByRole('checkbox').click();
    await expect
      .poll(() => new Set(commitsTo.map(String)))
      .toEqual(new Set([[cloudTask, cloud].join()]));
    // The request event fires before the server acknowledges the edit.
    await expect
      .poll(() => page.evaluate(() => window.store.outbox.size))
      .toBe(0);
  });

  await test.step('while connected to the Cloud Server, reads and edits a drive on this device', async () => {
    const menu = page.getByRole('menu');
    await sideBarDriveSwitcher(page).click();
    await menu.getByRole('menuitem', { name: /Cloud project/ }).click();
    await expect(main).toHaveAttribute('about', project);
    await page.evaluate(() => window.store.setServerConnected(true));
    // Nothing of the earlier visit may help: start on the Cloud Server.
    await page.reload();
    await expect
      .poll(() => page.evaluate(() => window.store?.getServerUrl()))
      .toBe(cloud);
    commitsTo.length = 0;
    await openAllTasks();
    await expect(row('Fix the roof')).toBeVisible();
    await expect(notice).toContainText('Garden project');
    await expect(notice).not.toContainText('Shed');

    // Opening it reads it from the node that has it as well.
    await row('Fix the roof').getByRole('link').first().click();
    await expect(main).toHaveAttribute('about', shed.task);
    await expect(main).toContainText('Fix the roof');
    await page.evaluate(() => window.store.setServerConnected(true));
    await openAllTasks();

    await row('Fix the roof').getByRole('checkbox').click();
    await expect
      .poll(() => new Set(commitsTo.map(String)))
      .toEqual(new Set([[shed.task, embedded].join()]));
    await expect
      .poll(() => page.evaluate(() => window.store.outbox.size))
      .toBe(0);
    // The real node has it, not just this page.
    const saved = await page.evaluate(
      async ({ id, own, completedAt, origin }) => {
        const stored = await window.store.fetchResourceFromServer(id, {
          drive: own,
          trustedServer: origin,
          noWebSocket: true,
          transient: true,
        });

        return stored.get(completedAt);
      },
      {
        id: shed.task,
        own: shed.drive,
        completedAt: taskSchema.properties.completedAt,
        origin: embedded,
      },
    );
    expect(saved).toEqual(expect.any(Number));
    expect(await page.evaluate(() => window.store.getServerUrl())).toBe(cloud);
  });

  await test.step('after leaving the Cloud Server’s drive, still sends a check there', async () => {
    await sideBarDriveSwitcher(page).click();
    await page
      .getByRole('menu')
      .getByRole('menuitem', { name: /Dev drive/ })
      .click();
    await expect(main).toHaveAttribute('about', home);
    await expect
      .poll(() => page.evaluate(() => window.store.getServerUrl()))
      .toBe(embedded);
    await page.evaluate(() => window.store.setServerConnected(true));
    await openAllTasks();
    commitsTo.length = 0;
    await row('Order the signs').getByRole('checkbox').click();
    await expect
      .poll(() => new Set(commitsTo.map(String)))
      .toEqual(new Set([[cloudTask, cloud].join()]));
    await expect
      .poll(() => page.evaluate(() => window.store.outbox.size))
      .toBe(0);
  });

  await test.step('shows the tasks of a restored drive without a retry', async () => {
    // A restore writes to the embedded node, which is connected.
    await expect(notice).toContainText('Garden project');
    await expect(notice.getByRole('button', { name: 'Retry' })).toBeEnabled();

    restored = true;
    // What a Cloud Vault restore does once the drive is on the device.
    await page.evaluate(id => window.store.reloadResource(id), missing);
    await expect(row('Water the plants')).toBeVisible();
    await expect(notice).toBeHidden();
  });
});

test('desktop My tasks groups drives of dead servers and removes them from the list for good', async ({
  page,
  browserDiagnostics,
}) => {
  const old = Array.from(
    { length: 9 },
    (_, i) => `http://localhost:4711/drive/2ttt7w46e${i}`,
  );
  const typo = ['http://dawdawd/drive/a', 'http://dawdawd/drive/b'];
  const missing = ['atomic:garden-project', 'atomic:attic', 'atomic:cellar'];
  const { agent, home } = await page.evaluate(
    async ({ drives, saved, name, assignees }) => {
      const store = window.store;
      const personal = await store.getResource(
        (await store.privateDriveSubject())!,
      );
      const list = (personal.get(drives) as string[] | undefined) ?? [];
      await personal.set(drives, [...list, ...saved]);
      await personal.save();
      const me = store.getAgent()!.subject!;
      const task = await store.newResource({
        parent: personal.subject,
        propVals: { [name]: 'Sweep the yard', [assignees]: [me] },
      });
      await task.save();

      return { agent: me, home: personal.subject };
    },
    {
      drives: server.properties.drives,
      saved: [...old, ...typo],
      name: core.properties.name,
      assignees: taskSchema.properties.assignees,
    },
  );
  await waitForSynced(page);
  await pretendToBeTheApp(page);
  await page.addInitScript(() => {
    localStorage.removeItem('serverUrlExplicit');
    localStorage.setItem('ws-disconnected', '1');
  });
  await connectOverHttp(page);
  await page.route(/^http:\/\/(localhost:4711|dawdawd)\//, route =>
    route.abort('connectionrefused'),
  );
  await mockAccount(
    page,
    { agent, home },
    missing.map((id, i) => ({
      drive_subject: id,
      drive_name: ['Garden project', 'Attic', 'Cellar'][i],
    })),
  );
  browserDiagnostics.expect(
    'error',
    /^Failed to load resource: (net::ERR_CONNECTION_REFUSED|the server responded with a status of 404 \(Not Found\))$/,
    'The dead servers refuse, and the embedded node lacks the other drives.',
    200,
    /^http:\/\/(localhost:4711|dawdawd|localhost:9883\/resource)/,
    { optional: true },
  );
  browserDiagnostics.expect(
    'error',
    /^(http:\/\/(localhost:4711|dawdawd)\/|atomic:(garden-project|attic|cellar) )/,
    'The SDK reports each of those misses.',
    200,
    undefined,
    { optional: true },
  );
  browserDiagnostics.expect(
    'warning',
    /^\[atomic\] http:\/\/(localhost:4711|dawdawd) is unreachable/,
    'Once per page load, and only when one of its drives is looked up.',
    4,
    undefined,
    { optional: true },
  );
  await page.reload();
  await expect(currentDriveTitle(page)).toHaveText('Dev drive');

  const main = page.getByRole('main');
  const notice = main.getByTestId('drive-load-notice');
  const task = main
    .getByTestId('issue-row')
    .filter({ hasText: 'Sweep the yard' });

  const openAllTasks = async () => {
    await page.getByTestId('tasks-open-page').click();
    await main.getByRole('button', { name: 'All drives' }).click();
    await expect(task).toBeVisible();
    // Every drive has answered or failed.
    await expect(notice.getByRole('button', { name: 'Retry' })).toBeEnabled();
  };

  await openAllTasks();
  // The task that did load stays above the notice.
  expect((await task.boundingBox())!.y).toBeLessThan(
    (await notice.boundingBox())!.y,
  );
  await notice.getByText('More loading issues (2)').click();
  const line = (summary: string) =>
    notice.locator('div').filter({
      has: page.locator(`:scope > strong:text-is("${summary}")`),
    });
  await expect(line('Couldn’t reach localhost:4711')).toContainText(
    '9 drives there',
  );
  await expect(line('Couldn’t reach dawdawd')).toContainText('2 drives there');
  await expect(notice).not.toContainText('2ttt7w46e');
  await expect(notice).toContainText('These drives aren’t on this device yet');

  // From here on the only edit is to the person's own list.
  const edited: string[] = [];
  page.on('request', request => {
    if (
      request.method() === 'POST' &&
      new URL(request.url()).pathname === '/commit'
    )
      edited.push(request.postDataJSON()[commits.properties.subject]);
  });
  const dialog = page.getByRole('dialog');

  const removeAll = async (
    summary: string,
    title: string,
    entries: string[],
  ) => {
    const problem = line(summary);
    // A shorter list is read again; the notice settles after that.
    await expect(notice.getByRole('button', { name: 'Retry' })).toBeEnabled();
    if (!(await problem.isVisible()))
      await notice.getByText('More loading issues').click();
    await problem.getByRole('button', { name: 'Remove from my list' }).click();
    await expect(dialog).toContainText(title);
    await expect(dialog).toContainText('Nothing in the drives is deleted.');
    await expect(dialog.getByRole('listitem')).toHaveText(entries);
    await dialog.getByRole('button', { name: 'Remove from my list' }).click();
    await expect(dialog).toBeHidden();
    await expect(problem).toBeHidden();
  };

  await removeAll(
    'Couldn’t reach localhost:4711',
    'Remove 9 drives from your list?',
    old,
  );
  // A drive that isn't here can still be in Cloud Vault or on a team's server.
  await expect(notice).toContainText('Garden project');
  await expect(
    notice.getByRole('button', { name: 'Remove from my list' }),
  ).toHaveCount(1);
  await expect(notice).toContainText('Couldn’t reach dawdawd');
  await expect
    .poll(() => page.evaluate(() => window.store.outbox.size))
    .toBe(0);

  await page.reload();
  await expect(currentDriveTitle(page)).toHaveText('Dev drive');
  await openAllTasks();
  await expect(notice).toContainText('Couldn’t reach dawdawd');
  await expect(notice).not.toContainText('localhost:4711');
  await expect(notice).toContainText('Garden project');
  expect(new Set(edited)).toEqual(new Set([home]));
});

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
