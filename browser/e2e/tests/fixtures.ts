import { test as base, expect, type BrowserContext } from '@playwright/test';

import { collectFailureState } from './failure-state';
import { DiagnosticCollector } from './diagnostic-collector';
import { TransportCollector } from './transport-collector';
import { RouteOwner } from './route-owner';

export * from '@playwright/test';

/** No global allowlist: expected failures belong to the test that causes them. */
export const test = base.extend<{
  browserDiagnostics: Pick<DiagnosticCollector, 'expect'>;
}>({
  browserDiagnostics: [
    async ({ browser, context: defaultContext }, use, testInfo) => {
      const diagnostics = new DiagnosticCollector();
      const transport = new TransportCollector();
      const routes = new RouteOwner();
      const watched = new Set<BrowserContext>();
      const ownedContexts = new Set<BrowserContext>();
      const closedContexts = new Set<BrowserContext>();

      const watch = async (context: BrowserContext) => {
        if (watched.has(context)) return;
        watched.add(context);
        context.once('close', () => closedContexts.add(context));
        routes.watch(context);
        diagnostics.start(context);
        transport.start(context);
        await context.addInitScript(() => {
          const load = {
            longTasks: [] as Array<{ start: number; duration: number }>,
            maxTimerLagMs: 0,
          };
          window.__e2eLoad = load;

          if (PerformanceObserver.supportedEntryTypes.includes('longtask')) {
            new PerformanceObserver(list => {
              for (const entry of list.getEntries())
                load.longTasks.push({
                  start: entry.startTime,
                  duration: entry.duration,
                });
              load.longTasks = load.longTasks.slice(-100);
            }).observe({ entryTypes: ['longtask'] });
          }

          let previous = performance.now();
          setInterval(() => {
            const now = performance.now();
            load.maxTimerLagMs = Math.max(
              load.maxTimerLagMs,
              now - previous - 1000,
            );
            previous = now;
          }, 1000);
        });

        // General UI tests use an empty discovery room, independent of public
        // service availability. verify-peer-mesh.mjs separately exercises real
        // signaling, authenticated WebRTC, persistence and reconciliation.
        // General view tests cover compatibility without a catalog. Collection
        // frame specs explicitly point the app at the catalog under test.
        await context.route('**/__atomic-e2e/native-views', route =>
          route.fulfill({ json: { version: 0, entries: [] } }),
        );
        await installEmptyDiscoveryRoom(context);
        await openSidebarPanels(context);
        await installAbsentLocalOllama(context);
        await installStubbedWebSearchMcp(context);
      };

      // Depend on context so assertions run BEFORE Playwright closes it. The
      // auto fixture still runs before page setup/navigation. Wrap creation so additional
      // users, popups and tabs are observed before their first navigation too.
      const newContext = browser.newContext;

      browser.newContext = async options => {
        const context = await newContext.call(browser, options);
        ownedContexts.add(context);
        await watch(context);

        return context;
      };

      try {
        await watch(defaultContext);
        await Promise.all(browser.contexts().map(watch));
        await use({
          expect: (...args) => diagnostics.expect(...args),
        });
      } finally {
        const cleanupErrors: unknown[] = [];
        const liveContexts = () =>
          [...watched].filter(context => !closedContexts.has(context));
        const livePages = () =>
          [
            ...new Set(liveContexts().flatMap(context => context.pages())),
          ].filter(page => !page.isClosed());

        // Every step is bounded: a teardown that waits forever turns any
        // failure into "Tearing down exceeded the test timeout" and hides it.
        // A step that runs out of time fails the test, unless `bestEffort`
        // says the wait only lets late diagnostics arrive.
        const settle = async (
          phase: string,
          work: Array<() => Promise<unknown>>,
          { timeoutMs = 10_000, bestEffort = false } = {},
        ) => {
          const results = await Promise.allSettled(
            work.map(task => {
              let timer: ReturnType<typeof setTimeout> | undefined;
              const lapsed = new Promise((resolve, reject) => {
                timer = setTimeout(
                  () =>
                    bestEffort
                      ? resolve(undefined)
                      : reject(new Error(`Timed out after ${timeoutMs}ms`)),
                  timeoutMs,
                );
              });

              return Promise.race([
                Promise.resolve().then(task),
                lapsed,
              ]).finally(() => clearTimeout(timer));
            }),
          );

          for (const result of results) {
            if (result.status === 'rejected') {
              cleanupErrors.push(new Error(phase, { cause: result.reason }));
            }
          }
        };

        // A callback or response can fail only during teardown after the test
        // body passed. Cache bounded ORIGINAL state before unloading any page.
        const originalStates = new Map<
          import('@playwright/test').Page,
          { state: unknown }
        >();

        const captureOriginal = async (
          page: import('@playwright/test').Page,
        ) => {
          const url = page.url();
          let timer: ReturnType<typeof setTimeout> | undefined;

          try {
            const state = await Promise.race([
              collectFailureState(page),
              new Promise(resolve => {
                timer = setTimeout(
                  () => resolve({ url, unavailable: 'page did not respond' }),
                  2000,
                );
              }),
            ]);
            originalStates.set(page, { state });
          } catch {
            originalStates.set(page, {
              state: { url, unavailable: 'page closed or crashed' },
            });
          } finally {
            clearTimeout(timer);
          }
        };

        await Promise.all(livePages().slice(0, 5).map(captureOriginal));

        // Removing mocks while the app is alive lets its next catalog/model
        // poll escape. Unloading BEFORE a held response arrives hides real 500
        // diagnostics. Deliver callbacks and HTTP bodies first, mocks intact.
        await settle(
          'Could not deliver browser routes',
          [() => routes.drain()],
          {
            timeoutMs: 20_000,
          },
        );
        await settle(
          'Could not finish browser diagnostic delivery',
          livePages().map(page => () => page.evaluate(() => Promise.resolve())),
          { timeoutMs: 5_000, bestEffort: true },
        );
        await settle(
          'Could not deliver follow-up browser routes',
          [() => routes.drain()],
          {
            timeoutMs: 20_000,
          },
        );
        await Promise.all(
          livePages()
            .filter(page => !originalStates.has(page))
            .slice(0, Math.max(0, 5 - originalStates.size))
            .map(captureOriginal),
        );
        // about:blank has an opaque origin, so a test's init script that
        // touches storage throws there. That document only exists because
        // teardown navigates to it; its storage errors are not test evidence.
        const unloadMark = diagnostics.mark();
        await settle(
          'Could not unload browser pages',
          livePages().map(
            page => () =>
              page.goto('about:blank', { waitUntil: 'commit', timeout: 5000 }),
          ),
        );
        await settle('Could not remove browser routes', [
          ...livePages().map(
            page => () => page.unrouteAll({ behavior: 'wait' }),
          ),
          ...liveContexts().map(
            context => () => context.unrouteAll({ behavior: 'wait' }),
          ),
        ]);
        // Keep collectors active through every cleanup, including owned tabs.
        await settle(
          'Could not close test-owned browser contexts',
          [...ownedContexts].map(context => () => context.close()),
        );
        cleanupErrors.push(...routes.failures());
        // Init scripts run after `commit`. Owned contexts are closed; a
        // round trip on each remaining blank page lets its errors arrive.
        await settle(
          'Could not finish blank page diagnostic delivery',
          livePages().map(page => () => page.evaluate(() => undefined)),
          { timeoutMs: 5_000, bestEffort: true },
        );
        diagnostics.discardSince(
          unloadMark,
          entry =>
            entry.kind === 'pageerror' &&
            entry.url === 'about:blank' &&
            /^SecurityError: Failed to read the '(?:local|session)Storage' property from 'Window'/.test(
              entry.message,
            ),
        );
        const { entries, expectations, unexpected, missing } =
          diagnostics.snapshot();
        browser.newContext = newContext;
        diagnostics.dispose();
        transport.dispose();
        routes.dispose();

        if (
          testInfo.status !== testInfo.expectedStatus ||
          unexpected.length ||
          missing.length ||
          cleanupErrors.length
        ) {
          const closedPages = transport
            .pages()
            .filter(page => page.isClosed())
            .slice(0, 5);

          if (closedPages.length) {
            await testInfo.attach('closed-page-transports', {
              body: JSON.stringify(
                closedPages.map(page => ({
                  transportEvents: transport.snapshot(page),
                })),
              ),
              contentType: 'application/json',
            });
          }

          await Promise.allSettled(
            [...originalStates].map(([page, { state }], index) =>
              testInfo.attach(`failure-state-${index}`, {
                body: JSON.stringify(
                  { state, transportEvents: transport.snapshot(page) },
                  null,
                  2,
                ),
                contentType: 'application/json',
              }),
            ),
          );

          if (cleanupErrors.length) {
            await testInfo.attach('browser-cleanup-errors', {
              body: JSON.stringify(
                cleanupErrors.map(error =>
                  error instanceof Error ? error.stack : String(error),
                ),
                null,
                2,
              ),
              contentType: 'application/json',
            });
          }
        }

        if (entries.length || expectations.length) {
          await testInfo.attach('browser-diagnostics', {
            body: JSON.stringify(
              {
                entries,
                expectations,
              },
              null,
              2,
            ),
            contentType: 'application/json',
          });
        }

        expect(
          unexpected.slice(0, 20),
          `Unexpected browser warnings/errors (${unexpected.length}); first 20 shown, full browser-diagnostics attached`,
        ).toEqual([]);
        expect(missing, 'Expected diagnostic count did not match').toEqual([]);
        expect(
          cleanupErrors,
          'Browser route teardown failed; original callback errors must remain visible',
        ).toEqual([]);
      }
    },
    { auto: true },
  ],
});

export default test;

/** Isolated UI fixtures do not depend on the public discovery service.
 *
 * Matched by PATH, deliberately, and not by host. This used to name
 * `atomicserver.eu`, which is a copy of a decision made in
 * `defaultPeerSignalingUrl` (data-browser/src/helpers/browserPeerSync.ts):
 * that function picks the SaaS portal for the origin the app is served from,
 * and when #1699 made it answer `atomic.place` for every non-staging origin,
 * this pattern stopped matching and every context dialled production.
 *
 * What made that expensive is that it is silent where it matters. On a box
 * that can reach the host the socket simply connects, nothing is logged, and
 * the suite passes while depending on the public service this fixture exists
 * to remove; only where the host is unreachable does it surface, and then as
 * a console error failing twelve specs that have nothing to do with peers.
 * A host list here cannot notice either case, so there is no host list.
 *
 * A signaling server running beside the test is a different thing from the
 * public one and stays connected, so a setup pointing at a local one is not
 * broken by intercepting everything.
 */
function isLocalSignalingHost(url: string): boolean {
  try {
    const { hostname } = new URL(url);

    return (
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname === '[::1]' ||
      hostname === '::1' ||
      hostname.endsWith('.localhost')
    );
  } catch {
    return false;
  }
}

/** Local AI discovery answers "no Ollama here", on every runner alike.
 *
 * The same shape as the discovery room above, for the same reason. Opening the
 * AI sidebar with no provider configured mounts `LocalOllamaDiscovery`, which
 * fetches `localhost:11434/api/tags` to offer "Use local Ollama" when it is
 * there. The component handles the failure correctly and reports "could not be
 * reached", but a refused connection is logged by the browser before any
 * application code runs, and `.catch()` cannot unlog it. The diagnostics
 * fixture counts that line, so the test fails on an error the product was
 * right to ignore.
 *
 * What makes it worth a fixture rather than a per-spec route is that the
 * outcome depends on the machine. A runner with Ollama installed connects and
 * logs nothing; a runner without it logs the refusal. So the suite passes or
 * fails on whether an optional developer tool happens to be running beside it,
 * which is how develop run 4647 went red on right-panel-lifecycle: it opens the
 * AI sidebar at tablet width and has nothing to do with AI. Measured as an A/B
 * over six four-worker rounds each, same eight specs, store wiped before every
 * round: without this route the spec failed in 2 of 6 and the diagnostics of
 * exactly those two rounds carried `http://localhost:11434/api/tags`; with it,
 * 0 of 6 and the URL appears in none of them.
 *
 * Fulfilled rather than aborted, and with 200 rather than an error status,
 * because both of those are logged too and would only move the line. A 200
 * whose body has no `models` array is the one answer that reaches the
 * component's "unavailable" branch silently, which is what a machine without
 * Ollama should look like.
 *
 * Specs that drive local AI on purpose (ai-settings, ollama-feedback) register
 * their own `page.route` for this URL, and a page route is matched ahead of a
 * context route, so they keep their own answers.
 */
export async function installAbsentLocalOllama(context: BrowserContext) {
  await context.route('http://localhost:11434/**', route =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({}),
    }),
  );
}

/** The hosted web-search MCP server answers from a stub, on every runner alike.
 *
 * Opening the AI sidebar connects to the default MCP servers, and the web
 * search one is a public third-party host. Whatever that host answers is
 * logged by the browser when it is an error status: its 405 to the optional
 * GET stream failed "opening AI chat closes the left sidebar at tablet width"
 * in every attempt of one run, in a spec that has nothing to do with search.
 * `enableAIForTesting` already stubs the same host for the AI specs; this does
 * it for every spec, so the suite no longer depends on a service it does not
 * own. A page route is matched ahead of this context route, so a spec that
 * registers its own answer keeps it.
 */
export async function installStubbedWebSearchMcp(context: BrowserContext) {
  await context.route('https://mcp.exa.ai/**', async route => {
    if (route.request().method() !== 'POST') {
      await route.fulfill({ status: 204 });

      return;
    }

    const request = route.request().postDataJSON();

    if (request.id === undefined) {
      await route.fulfill({ status: 202, body: '' });

      return;
    }

    const result =
      request.method === 'initialize'
        ? {
            protocolVersion: request.params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'Test search', version: '1' },
          }
        : { tools: [] };
    await route.fulfill({ json: { jsonrpc: '2.0', id: request.id, result } });
  });
}

/**
 * Sidebar panels start collapsed for a new user. The specs drive the rows
 * inside them, so open the panels that hold content unless a test already
 * chose (the stored value wins).
 */
export async function openSidebarPanels(context: BrowserContext) {
  await context.addInitScript(() => {
    for (const key of [
      'favoritesPanelHeight',
      'sharedWithMePanelHeight',
      'messagesPanelHeight',
      'aiChatsPanelHeight',
    ]) {
      try {
        if (localStorage.getItem(`${key}.open`) === null) {
          localStorage.setItem(`${key}.open`, 'true');
        }
      } catch {
        // Storage can be unavailable on about:blank.
      }
    }
  });
}

export async function installEmptyDiscoveryRoom(context: BrowserContext) {
  await context.routeWebSocket(/\/webrtc-signal(\?|$)/, socket => {
    if (isLocalSignalingHost(socket.url())) {
      socket.connectToServer();

      return;
    }

    socket.onMessage(message => {
      if (typeof message === 'string' && JSON.parse(message).type === 'join') {
        socket.send(
          JSON.stringify({ type: 'joined', peers: [], iceServers: [] }),
        );
      }
    });
  });
}
