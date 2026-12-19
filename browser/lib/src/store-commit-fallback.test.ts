import { afterEach, describe, expect, it, vi } from 'vitest';
import { Store } from './store.js';
import { AtomicError, ErrorType } from './error.js';
import type { Commit } from './commit.js';
import { ErrorCode } from './ws-v2.js';

afterEach(() => vi.unstubAllGlobals());

describe('commit transport fallback', () => {
  const enrollment =
    'Drive did:ad:private is not enrolled for sync on this node.';
  const settled = 'Destroy commit has no such resource to destroy on this node';

  it.each([
    { message: enrollment, code: undefined, destroy: false },
    { message: enrollment, code: ErrorCode.SYNC_REJECTED, destroy: false },
    {
      message: 'Missing Loro ops',
      code: ErrorCode.PENDING_DEPS,
      destroy: false,
    },
    { message: settled, code: undefined, destroy: true },
    { message: settled, code: ErrorCode.DESTROY_SETTLED, destroy: true },
  ])(
    'does not retry a server refusal over HTTP ($message, code $code)',
    async ({ message, code, destroy }) => {
      const store = new Store({ serverUrl: 'https://example.com' });
      vi.stubGlobal('WebSocket', { OPEN: 1 });
      const rejected = new AtomicError(message, ErrorType.Server, code);
      const internals = store as unknown as {
        getWebSocketForEndpoint: () => unknown;
        client: { postCommit: () => Promise<Commit> };
      };
      vi.spyOn(internals, 'getWebSocketForEndpoint').mockReturnValue({
        readyState: 1,
        postCommit: vi.fn().mockRejectedValue(rejected),
      });
      const http = vi
        .spyOn(internals.client, 'postCommit')
        .mockRejectedValue(rejected);
      await expect(
        store.postCommit(
          { subject: 'did:ad:edit', destroy } as Commit,
          'https://example.com/commit',
        ),
      ).rejects.toBe(rejected);
      expect(http).not.toHaveBeenCalled();
    },
  );

  it('does not retry a BUSY refusal over HTTP', async () => {
    const store = new Store({ serverUrl: 'https://example.com' });
    vi.stubGlobal('WebSocket', { OPEN: 1 });
    const busy = new AtomicError(
      'Server busy; retry_after_ms=2000',
      ErrorType.Server,
      ErrorCode.BUSY,
    );
    busy.retryAfterMs = 2000;
    const internals = store as unknown as {
      getWebSocketForEndpoint: () => unknown;
      client: { postCommit: () => Promise<Commit> };
    };
    vi.spyOn(internals, 'getWebSocketForEndpoint').mockReturnValue({
      readyState: 1,
      postCommit: vi.fn().mockRejectedValue(busy),
    });
    const http = vi.spyOn(internals.client, 'postCommit');
    await expect(
      store.postCommit(
        { subject: 'did:ad:edit' } as Commit,
        'https://example.com/commit',
      ),
    ).rejects.toBe(busy);
    expect(http).not.toHaveBeenCalled();
  });

  it('still uses HTTP when the socket transport fails', async () => {
    const store = new Store({ serverUrl: 'https://example.com' });
    vi.stubGlobal('WebSocket', { OPEN: 1 });
    const commit = { subject: 'did:ad:edit' } as Commit;
    const internals = store as unknown as {
      getWebSocketForEndpoint: () => unknown;
      client: { postCommit: () => Promise<Commit> };
    };
    vi.spyOn(internals, 'getWebSocketForEndpoint').mockReturnValue({
      readyState: 1,
      postCommit: vi.fn().mockRejectedValue(new Error('socket closed')),
    });
    const http = vi
      .spyOn(internals.client, 'postCommit')
      .mockResolvedValue(commit);
    await expect(
      store.postCommit(commit, 'https://example.com/commit'),
    ).resolves.toBe(commit);
    expect(http).toHaveBeenCalledTimes(1);
  });
});
