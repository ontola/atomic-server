import {
  Agent,
  collections,
  core,
  dataBrowser,
  generateKeyPair,
  server,
} from '@tomic/lib';
import { managedTest as test, expect } from './deployment-fixtures';
import { FRONTEND_URL, signInJourney } from './test-utils';

for (const retry of [false, true]) {
  test(
    retry
      ? 'desktop sign-in retries a failed account check without asking for the secret again'
      : 'fresh desktop sign-in opens the hosted home after a local miss without asking for recovery',
    signInJourney,
    async ({ page, browserDiagnostics }) => {
      // No devDrive here. The embedded node has never seen this identity.
      const { privateKey, publicKey } = await generateKeyPair();
      const agent = `atomic:agent:${publicKey}`;
      const secret = Agent.buildSecret(privateKey, agent);
      const home = await Agent.privateDriveSubjectFromSecret(secret);
      const local = 'http://localhost:9896';
      const cloud = 'http://localhost:9897';
      const item = {
        '@id': 'atomic:hosted-folder',
        [core.properties.isA]: [dataBrowser.classes.folder],
        [core.properties.parent]: home,
        [core.properties.name]: 'Only on the hosted home',
      };

      await page.addInitScript(shouldOpen => {
        if (window !== window.top) return;
        Object.assign(window, {
          __ATOMIC_EMBEDDED_NODE_PORT__: 9896,
          __TAURI_INTERNALS__: {
            invoke: async (name: string) => {
              if (name === 'discover_workspace' || name === 'fetch_workspace')
                document.documentElement.dataset.recovery = name;

              return null;
            },
          },
        });
        // Checking just the final drive misses the flash of recovery UI.
        new MutationObserver(() => {
          const prompt = document.body?.innerText.match(
            /Find your workspace|Fetch workspace|Bringing your workspace to this device|Which drive do you want to restore|Bring your data back|(?:drive|page) could not be|isn't on this device yet|The server did not answer/,
          );

          if (
            prompt ||
            (shouldOpen &&
              document.body?.innerText.includes('Couldn’t open your drive'))
          ) {
            document.documentElement.dataset.recovery =
              prompt?.[0] ?? 'unexpected recovery';
          }
        }).observe(document, {
          subtree: true,
          childList: true,
          characterData: true,
        });
      }, !retry);

      await page.routeWebSocket('**/ws', () => {});
      await page.route('https://dns.iroh.link/pkarr/**', route =>
        route.fulfill({ status: 204 }),
      );
      if (retry)
        browserDiagnostics.expect(
          'error',
          /^Failed to load resource: the server responded with a status of 503 \(Service Unavailable\)$/,
          'Simulate an unavailable account service.',
          1,
          /\/api\/auth\/agent\/challenge$/,
        );
      let localMiss = false;
      let online = !retry;
      const release = Promise.withResolvers<void>();
      let enrollments = 0;
      const unexpected: string[] = [];
      await page.route('**/api/**', async route => {
        const request = route.request();
        const { pathname, searchParams } = new URL(request.url());
        const authorized =
          request.headers().authorization === 'Bearer test-desktop';

        if (pathname === '/api/auth/agent/challenge') {
          if (!online) return route.fulfill({ status: 503 });

          return route.fulfill({
            json: { nonce: 'one', challenge: 'atomic-signin one desktop 9' },
          });
        }

        if (pathname === '/api/auth/agent' && searchParams.has('bearer')) {
          // The local read can finish before the account service signs us in.
          await release.promise;

          return route.fulfill({
            json: { signed_in: true, token: 'test-desktop' },
          });
        }

        if (!authorized || pathname === '/api/drives/host')
          return route.fulfill({ status: 204 });

        if (pathname === '/api/sync-enrollments') {
          enrollments++;

          return route.fulfill({
            json: [
              {
                agent_subject: agent,
                drive_subject: home,
                http_origin: cloud,
                status: 'Active',
                resource_count: 2,
              },
            ],
          });
        }

        if (
          /^\/api\/cloud-vault\/[^/]+\/(key|objects|download-urls)$/.test(
            pathname,
          )
        )
          unexpected.push(pathname);
        const portal: Record<string, unknown> = {
          '/api/me': { email: 'desktop@example.com' },
          '/api/recovery-secret': {
            agent_subject: agent,
            drive_subject: home,
            wrappers: [],
          },
          '/api/cloud-vault/eligibility': { can_enroll: false },
          '/api/cloud-vault/drives': [
            {
              drive_subject: home,
              drive_pseudonym: 'backup',
              agent_subject: agent,
              status: 'active',
              last_backup_at: 1,
            },
          ],
          '/api/cloud-vault/backup/state': { confirmed_objects: 3 },
        };

        return route.fulfill({ json: portal[pathname] ?? [] });
      });
      // Without an account the app looks here once more, before it asks the
      // public record of the drive where it is. Then it looks every 3 seconds
      // whether another device brought the drive, for the 8 seconds in which it
      // says that it is looking.
      const localMisses = retry ? 6 : 1;
      browserDiagnostics.expect(
        'error',
        /^Failed to load resource: the server responded with a status of 404 \(Not Found\)$/,
        'The fresh embedded node does not have the hosted home.',
        localMisses,
        new RegExp(`^${local}/resource\\?subject=${encodeURIComponent(home)}$`),
        { optional: true },
      );
      browserDiagnostics.expect(
        'error',
        new RegExp(`^${home} .*Not found`),
        'The SDK reports the missing home on the embedded node.',
        localMisses,
        undefined,
        { optional: true },
      );
      await page.route(
        url =>
          url.origin === local ||
          url.origin === cloud ||
          url.pathname === '/server',
        async route => {
          const url = new URL(route.request().url());
          if (url.pathname === '/commit') unexpected.push(url.pathname);
          const subject = url.searchParams.get('subject') ?? url.href;
          const json: Record<string, unknown> = { '@id': subject };

          if (subject === home && url.origin === local) {
            await route.fulfill({ status: 404, body: 'Not found' });
            localMiss = true;

            return;
          }

          if (subject === home) {
            json[core.properties.isA] = [server.classes.drive];
            json[core.properties.name] = 'Hosted home';
            json[core.properties.parent] = agent;
          } else if (subject === item['@id']) {
            Object.assign(json, item);
          } else if (url.pathname === '/query') {
            const children =
              url.origin === cloud &&
              url.searchParams.get('property') === core.properties.parent &&
              url.searchParams.get('value') === home;
            json[core.properties.isA] = [collections.classes.collection];
            json[collections.properties.members] = children ? [item] : [];
            json[collections.properties.totalMembers] = children ? 1 : 0;
          } else if (url.pathname === '/server') {
            json['https://atomicdata.dev/properties/server/version'] = '0.41.5';
          }

          return route.fulfill({ contentType: 'application/ad+json', json });
        },
      );

      await page.goto(`${FRONTEND_URL}/app/welcome?step=signin`);
      const input = page.getByLabel('Agent secret');
      await expect(input).toBeVisible({ timeout: 20_000 });
      // The anonymous socket satisfies startup. Keep the fixture on HTTP for
      // all signed reads, as the cloud socket can still be handshaking.
      await page.evaluate(() => window.store.disconnect());

      try {
        await input.fill(secret);
        await expect.poll(() => localMiss).toBe(true);
      } finally {
        release.resolve();
      }

      if (retry) {
        await expect(
          page.getByText('Looking for your drive…', { exact: true }),
        ).toBeVisible({ timeout: 20_000 });
        await expect(
          page.getByText('Couldn’t open your drive', { exact: true }),
        ).toBeVisible({ timeout: 20_000 });
        await expect(
          page.getByRole('button', { name: 'Try again' }),
        ).toBeVisible();
        await expect(input).toBeHidden();
        await expect(page.getByLabel('Email', { exact: true })).toBeHidden();
        expect(
          await page.evaluate(() => window.store.getAgent()?.subject),
        ).toBe(agent);
        expect(await page.evaluate(() => window.store.getServerUrl())).toBe(
          local,
        );
        online = true;
        await page.getByRole('button', { name: 'Try again' }).click();
      }

      const main = page.getByRole('main');
      await expect(main).toHaveAttribute('about', home, { timeout: 20_000 });
      await expect(
        main.getByText('Only on the hosted home').first(),
      ).toBeVisible();
      expect(enrollments).toBeGreaterThan(0);
      expect(await page.evaluate(() => window.store.getServerUrl())).toBe(
        cloud,
      );
      expect(unexpected).toEqual([]);
      await expect(page.locator('html')).not.toHaveAttribute(
        'data-recovery',
        /./,
      );
      expect(
        await page.evaluate(() => localStorage.getItem('serverUrlExplicit')),
      ).toBeNull();
      expect(
        await page.evaluate(() => localStorage.getItem('serverUrl')),
      ).not.toBe(JSON.stringify(cloud));
    },
  );
}
