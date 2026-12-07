import type { BrowserContext, Page, Request, Route } from '@playwright/test';

type Owner = BrowserContext | Page;
type Handler = Parameters<Page['route']>[1];

/** How long a delivery may take after its route callback has ended. */
const DELIVERY_WAIT_MS = 10_000;

/** Keep service stubs installed until their callbacks AND HTTP deliveries end. */
export class RouteOwner {
  private pending = new Set<Promise<void>>();
  private errors: unknown[] = [];
  private watched = new Set<Owner>();
  private cleanups: Array<() => void> = [];

  watch(context: BrowserContext): void {
    if (this.watched.has(context)) return;
    this.wrap(context);
    const watchPage = (page: Page) => this.wrap(page);
    context.pages().forEach(watchPage);
    context.on('page', watchPage);
    this.cleanups.push(() => context.off('page', watchPage));
  }

  private wrap(owner: Owner): void {
    if (this.watched.has(owner)) return;
    this.watched.add(owner);
    const handlers = new WeakMap<Handler, Handler>();
    const originalRoute = owner.route;
    const originalUnroute = owner.unroute;
    const invoke = this.invoke.bind(this);

    const route: Page['route'] = (url, handler, options) => {
      let wrapped = handlers.get(handler);

      if (!wrapped) {
        wrapped = function (
          this: unknown,
          intercepted: Route,
          request: Request,
        ) {
          return invoke(owner, handler, this, intercepted, request);
        };

        handlers.set(handler, wrapped);
      }

      return originalRoute.call(owner, url, wrapped, options);
    };

    const unroute: Page['unroute'] = (url, handler) =>
      originalUnroute.call(
        owner,
        url,
        handler ? (handlers.get(handler) ?? handler) : undefined,
      );
    owner.route = route;
    owner.unroute = unroute;
    this.cleanups.push(() => {
      if (owner.route === route) owner.route = originalRoute;
      if (owner.unroute === unroute) owner.unroute = originalUnroute;
    });
  }

  private async invoke(
    owner: Owner,
    handler: Handler,
    receiver: unknown,
    route: Route,
    request: Request,
  ): Promise<unknown> {
    const context = 'pages' in owner ? owner : owner.context();
    let page: Page | undefined;

    try {
      page = request.frame().page();
    } catch {
      // Service-worker requests have no frame; the context still owns them.
    }

    let delivered!: () => void;
    let closed!: () => void;
    let callbackFinished!: () => void;
    let failed = false;
    let ownerEnded = false;
    const terminal = new Promise<void>(resolve => (delivered = resolve));
    const ownerClosed = new Promise<null>(resolve => {
      closed = () => resolve(null);
    });
    const callback = new Promise<void>(resolve => (callbackFinished = resolve));

    const onTerminal = (finished: Request) => {
      if (finished === request) delivered();
    };

    const onClose = () => {
      ownerEnded = true;
      delivered();
      closed();
    };

    // Install before invoking user code: fulfill may finish before it returns.
    context.on('requestfinished', onTerminal);
    context.on('requestfailed', onTerminal);
    context.on('close', onClose);
    page?.on('close', onClose);

    // Chromium can fulfill a request and never report its response or end:
    // a credentialed cross-origin GET to a mocked portal did so, and drain()
    // then waited forever. Once the callback ends, wait a bounded time.
    let deliveryTimer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const deliveryLapsed = new Promise<null>(resolve => {
      void callback.then(() => {
        if (settled) return;
        deliveryTimer = setTimeout(() => resolve(null), DELIVERY_WAIT_MS);
      });
    });
    const ownerGone = Promise.race([ownerClosed, deliveryLapsed]);

    const delivery = Promise.race([callback, ownerClosed])
      .then(async () => {
        if (failed || ownerEnded) return;
        const response = await Promise.race([request.response(), ownerGone]);

        if (!response) return;
        // A completed pass-through handler does not own the lifetime of an SSE
        // stream. Headers are sufficient; ordinary HTTP bodies must finish so
        // a late fulfilled 500 reaches the still-live original document.
        if (response.headers()['content-type']?.includes('text/event-stream'))
          return;

        if ((await Promise.race([terminal, ownerGone])) === null) return;
        // A body can fail after response headers. Its requestfailed event is
        // terminal too; finished() need not resolve after that failure.
        if (ownerEnded || request.failure()) return;
        await Promise.race([response.finished(), ownerGone]);
      })
      .catch(error => {
        this.errors.push(error);
      })
      .finally(() => {
        settled = true;
        clearTimeout(deliveryTimer);
        context.off('requestfinished', onTerminal);
        context.off('requestfailed', onTerminal);
        context.off('close', onClose);
        page?.off('close', onClose);
        this.pending.delete(delivery);
      });
    this.pending.add(delivery);

    try {
      return await handler.call(receiver, route, request);
    } catch (error) {
      failed = true;
      this.errors.push(error);
      throw error;
    } finally {
      callbackFinished();
    }
  }

  async drain(): Promise<void> {
    while (this.pending.size) await Promise.all([...this.pending]);

    if (this.errors.length) {
      throw new AggregateError(this.errors, 'Browser route callbacks failed');
    }
  }

  failures(): unknown[] {
    return [...this.errors];
  }

  dispose(): void {
    this.cleanups
      .splice(0)
      .reverse()
      .forEach(cleanup => cleanup());
    this.watched.clear();
  }
}
