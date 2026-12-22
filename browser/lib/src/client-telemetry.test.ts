import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLIENT_BUCKETS_MS,
  ClientTelemetryAggregator,
  bucketIndex,
  browserFamily,
  clientTelemetryEndpoint,
  disableClientTelemetry,
  enableClientTelemetry,
  flushClientTelemetry,
  isListSubject,
  LAG_TICK_MS,
  recordClientOp,
  startClientOp,
  withClientOp,
} from './client-telemetry.js';

/** Empties the page's shared aggregator, so a test sees only its own ops. */
const drainGlobal = () =>
  (
    globalThis as unknown as {
      __atomicClientTelemetry: { aggregator: ClientTelemetryAggregator };
    }
  ).__atomicClientTelemetry.aggregator.drain(meta);

const meta = { app: '0.42.0', browser: 'chrome' as const };

describe('client telemetry', () => {
  afterEach(() => {
    disableClientTelemetry();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('puts a duration in the first bucket it does not exceed', () => {
    expect(bucketIndex(0)).toBe(0);
    expect(bucketIndex(1)).toBe(0);
    expect(bucketIndex(1.01)).toBe(1);
    expect(bucketIndex(1000)).toBe(CLIENT_BUCKETS_MS.indexOf(1000));
    expect(bucketIndex(30_000)).toBe(CLIENT_BUCKETS_MS.length - 1);
    expect(bucketIndex(30_001)).toBe(CLIENT_BUCKETS_MS.length);
  });

  it('counts per kind and keeps the slowest few with their breakdown', () => {
    const aggregator = new ClientTelemetryAggregator();

    aggregator.record('resource.fetch', 3);
    aggregator.record('resource.fetch', 4);
    aggregator.record('commit.ack', 40);

    for (const ms of [1200, 9000, 1500, 2000, 1100, 7000, 3000]) {
      aggregator.record('collection.load', ms, {
        server: ms - 100,
        queue: 50,
        local: -1,
      });
    }

    // Not a duration, or not a kind: dropped.
    aggregator.record('resource.fetch', Number.NaN);
    aggregator.record('resource.fetch', -5);
    aggregator.record('made.up' as never, 5);

    const report = aggregator.drain(meta)!;
    const counts = Object.fromEntries(report.ops.map(op => [op.k, op.b]));

    expect(report.v).toBe(1);
    expect(counts['resource.fetch'][bucketIndex(3)]).toBe(2);
    expect(counts['resource.fetch'].reduce((a, b) => a + b)).toBe(2);
    expect(counts['commit.ack'][bucketIndex(40)]).toBe(1);
    expect(counts['made.up']).toBeUndefined();
    expect(counts['collection.load'].reduce((a, b) => a + b)).toBe(7);
    expect(report.ops[0].b).toHaveLength(CLIENT_BUCKETS_MS.length + 1);

    expect(report.slow.map(s => s.ms)).toEqual([9000, 7000, 3000, 2000, 1500]);
    expect(report.slow[0]).toEqual({
      k: 'collection.load',
      ms: 9000,
      server: 8900,
      queue: 50,
    });

    // Drained: the next report starts empty.
    expect(aggregator.drain(meta)).toBeUndefined();
  });

  it('counts timer lag as a blocked main thread where no long tasks are reported', () => {
    // Firefox reports no `longtask` entries: a page blocked for seconds
    // there sent no long task at all (21 Dec 2026, every slow op was
    // Firefox and none said why).
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.stubGlobal('PerformanceObserver', undefined);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });

    try {
      drainGlobal();
      const end = startClientOp('resource.fetch');
      enableClientTelemetry('https://atomic.example');

      now += LAG_TICK_MS;
      vi.advanceTimersByTime(LAG_TICK_MS);
      // The thread was busy for three seconds: the next tick runs late.
      now += LAG_TICK_MS + 3000;
      vi.advanceTimersByTime(LAG_TICK_MS);
      end({ server: 10 });

      const report = drainGlobal()!;
      const longTasks = report.ops.find(op => op.k === 'longtask')!;
      expect(longTasks.b[bucketIndex(3000)]).toBe(1);
      expect(longTasks.b.reduce((a, b) => a + b)).toBe(1);
      expect(report.slow.find(op => op.k === 'resource.fetch')).toEqual({
        k: 'resource.fetch',
        ms: 3000 + 2 * LAG_TICK_MS,
        server: 10,
        stall: 3000,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports only kinds, numbers, a version and a browser family', () => {
    const aggregator = new ClientTelemetryAggregator();
    aggregator.record('query.fetch', 2500, { server: 2400 });
    const report = aggregator.drain(meta)!;

    expect(Object.keys(report).sort()).toEqual([
      'app',
      'browser',
      'ops',
      'slow',
      'v',
    ]);
    expect(JSON.stringify(report)).not.toMatch(/https?:|did:|atomic:/);
  });

  it('tells a list fetch from a resource fetch, like the server', () => {
    for (const list of [
      'https://atomicdata.dev/query?property=x&value=y&current_page=0',
      'http://localhost:9883/search?q=hello',
      'internal:/query?property=x',
      'https://example.com/commits',
      'https://example.com/collections/classes?page_size=30',
      'https://example.com/some/thing?current_page=2',
    ]) {
      expect(isListSubject(list), list).toBe(true);
    }

    for (const single of [
      'atomic:abc123',
      'did:ad:abc123',
      'https://atomicdata.dev/properties/name',
      'https://example.com/querystring-lookalike',
      'https://example.com/my-page?query=1',
    ]) {
      expect(isListSubject(single), single).toBe(false);
    }
  });

  it('names the browser family only', () => {
    expect(
      browserFamily(
        'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/131.0 Safari/537.36 Edg/131.0',
      ),
    ).toBe('edge');
    expect(
      browserFamily('Mozilla/5.0 (X11; Linux) Gecko/20100101 Firefox/133.0'),
    ).toBe('firefox');
    expect(
      browserFamily(
        'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/131.0 Safari/537.36',
      ),
    ).toBe('chrome');
    expect(
      browserFamily(
        'Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Version/18.0 Mobile Safari/604.1',
      ),
    ).toBe('safari');
    expect(browserFamily(undefined)).toBe('other');
  });

  it('sends nothing until the server asks', () => {
    const sendBeacon = vi.fn(() => true);
    vi.stubGlobal('navigator', { sendBeacon, userAgent: 'Firefox/133.0' });

    recordClientOp('resource.fetch', 12);
    expect(clientTelemetryEndpoint()).toBeUndefined();
    expect(flushClientTelemetry()).toBeUndefined();
    expect(sendBeacon).not.toHaveBeenCalled();

    // What was counted before the server asked goes in the first report.
    enableClientTelemetry('https://node.example:8443/some/page');
    expect(clientTelemetryEndpoint()).toBe(
      'https://node.example:8443/telemetry/client',
    );

    const report = flushClientTelemetry()!;
    expect(report.browser).toBe('firefox');
    expect(report.ops.find(op => op.k === 'resource.fetch')).toBeDefined();
    expect(sendBeacon).toHaveBeenCalledTimes(1);
    expect(sendBeacon).toHaveBeenCalledWith(
      'https://node.example:8443/telemetry/client',
      expect.any(Blob),
    );

    // Nothing new: nothing sent.
    expect(flushClientTelemetry()).toBeUndefined();
    expect(sendBeacon).toHaveBeenCalledTimes(1);

    disableClientTelemetry();
    recordClientOp('commit.ack', 30);
    expect(flushClientTelemetry()).toBeUndefined();
    expect(sendBeacon).toHaveBeenCalledTimes(1);
  });

  it('times what a perf span closes', () => {
    vi.spyOn(performance, 'now')
      .mockReturnValueOnce(1000)
      .mockReturnValueOnce(2500);
    const close = vi.fn();
    const end = withClientOp(close, 'commit.ack');
    end('ok');
    // A second close (an error after the success) counts no second op.
    end('late');

    expect(close).toHaveBeenCalledWith('ok');
    enableClientTelemetry('https://node.example');
    vi.stubGlobal('navigator', { sendBeacon: () => true, userAgent: '' });
    const report = flushClientTelemetry()!;
    expect(report.slow).toContainEqual({ k: 'commit.ack', ms: 1500 });
    expect(report.slow.filter(s => s.ms === 1500)).toHaveLength(1);
  });
});
