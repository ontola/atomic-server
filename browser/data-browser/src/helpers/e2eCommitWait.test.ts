import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../e2e/node_modules/@playwright/test/index.mjs', () => ({
  test: vi.fn(),
  expect: vi.fn(),
}));
vi.mock('../../../e2e/tests/fixtures', () => ({
  installEmptyDiscoveryRoom: vi.fn(),
  openSidebarPanels: vi.fn(),
}));
vi.mock('../../../e2e/tests/perf-attach', () => ({
  applyCpuThrottle: vi.fn(),
  envCpuThrottle: vi.fn(),
  registerPerfPage: vi.fn(),
}));

const helperModule = '../../../e2e/tests/test-utils';
const { waitForCommitOnCurrentResource } =
  await vi.importActual<Record<string, (...args: unknown[]) => Promise<void>>>(
    helperModule,
  );

function deferred() {
  let resolve!: (value?: unknown) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });

  return { promise, resolve, reject };
}

function pageFor(http: Promise<unknown>, websocket: Promise<unknown>) {
  return {
    waitForSelector: vi.fn(async () => ({
      getAttribute: vi.fn(async () => 'atomic:edited-resource'),
    })),
    waitForResponse: vi.fn(() => http),
    waitForFunction: vi
      .fn()
      .mockImplementationOnce(() => websocket)
      .mockResolvedValue(undefined),
  };
}

afterEach(() => vi.restoreAllMocks());

describe('commit acknowledgement transport alternatives', () => {
  it('accepts the WebSocket acknowledgement after the unused HTTP watcher times out', async () => {
    const http = deferred();
    const websocket = deferred();
    const page = pageFor(http.promise, websocket.promise);
    const result = waitForCommitOnCurrentResource(page);
    const completed = expect(result).resolves.toBeUndefined();
    await vi.waitFor(() => expect(page.waitForResponse).toHaveBeenCalled());

    http.reject(new Error('No HTTP commit response on the WebSocket path'));
    websocket.resolve();
    await completed;
    expect(page.waitForFunction).toHaveBeenCalledTimes(2);
  });

  it('accepts the HTTP acknowledgement after the unused WebSocket watcher fails', async () => {
    const http = deferred();
    const websocket = deferred();
    const page = pageFor(http.promise, websocket.promise);
    const result = waitForCommitOnCurrentResource(page);
    const completed = expect(result).resolves.toBeUndefined();
    await vi.waitFor(() => expect(page.waitForResponse).toHaveBeenCalled());

    websocket.reject(new Error('No WebSocket commit on the HTTP fallback'));
    http.resolve();
    await completed;
    expect(page.waitForFunction).toHaveBeenCalledTimes(2);
  });

  it('fails when neither transport acknowledges the commit', async () => {
    const http = deferred();
    const websocket = deferred();
    const page = pageFor(http.promise, websocket.promise);
    const result = waitForCommitOnCurrentResource(page);
    const failed = expect(result).rejects.toThrow();
    await vi.waitFor(() => expect(page.waitForResponse).toHaveBeenCalled());

    http.reject(new Error('HTTP commit absent'));
    websocket.reject(new Error('WebSocket commit absent'));
    await failed;
    expect(page.waitForFunction).toHaveBeenCalledTimes(1);
  });
});
