import { Resource } from './resource.js';
import { AtomicError, ErrorType, RequestCancelledError } from './error.js';
import { describe, it, vi, afterEach, expect as assert } from 'vitest';
import { testStore } from './test-store.js';
import { RetiredReadError, WSClient } from './websockets.js';
import {
  Tag,
  ErrorCode,
  CLIENT_CAPABILITIES,
  decodeCommit,
  encodeEphemeral,
  decodeEphemeral,
  EphemeralKind,
  Flags,
  encodeBlobResponse,
  encodeSyncPush,
  decodeSyncPush,
} from './ws-v2.js';
import {
  decodeHelloCaps,
  encodeChallenge,
  encodeCommitOkSlim,
  encodeCommitOkPaced,
  encodeSyncResend,
  encodeCommitOk,
  encodeError,
  encodeAuthOk,
  encodeSyncDiff,
} from './test-ws-v2-server.js';
import { LoroLoader } from './loro-loader.js';
import type { Commit } from './commit.js';
import type { ClientDbWorker } from './client-db.js';
import type { DriveSyncSession } from './store.js';
import { serializeDeterministically } from './commit.js';
import { blake3 } from '@noble/hashes/blake3.js';
import { bytesToHex } from './value.js';

/**
 * Frame-level tests for the client side of the COMMIT round trip and the
 * connection handshake, against a fake socket: what the client sends on
 * open, how it binds its AUTH proof to the server's CHALLENGE, and how a
 * `COMMIT_OK` (either form) or an `ERROR` settles exactly the pending
 * commit it names. Until 2026-09 this layer was only exercised through the
 * store's HTTP fallback, with `client.postCommit` mocked out.
 */
class FakeWebSocket {
  public static readonly OPEN = 1;
  public url: string;
  public protocol = 'atomicdata-ws.v2';
  public binaryType = 'arraybuffer';
  public readyState = 0;
  public sent: Uint8Array[] = [];
  readonly #listeners = new Map<string, Set<(e: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
  }

  public addEventListener(type: string, cb: (e: unknown) => void): void {
    const set = this.#listeners.get(type) ?? new Set();
    set.add(cb);
    this.#listeners.set(type, set);
  }

  public removeEventListener(type: string, cb: (e: unknown) => void): void {
    this.#listeners.get(type)?.delete(cb);
  }

  public send(data: Uint8Array | string): void {
    if (typeof data === 'string') {
      this.sent.push(new TextEncoder().encode(data));
    } else {
      this.sent.push(new Uint8Array(data));
    }
  }

  public close(): void {
    this.readyState = 3;
  }

  public fire(type: string, event: unknown): void {
    for (const cb of this.#listeners.get(type) ?? []) cb(event);
  }

  /** Deliver a binary frame from the "server". */
  public receive(frame: Uint8Array): void {
    const data = frame.buffer.slice(
      frame.byteOffset,
      frame.byteOffset + frame.byteLength,
    );
    this.fire('message', { data });
  }

  public open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.fire('open', {});
  }
}

const socketOf = (client: WSClient): FakeWebSocket =>
  (client as unknown as { ws: FakeWebSocket }).ws;

const framesWithTag = (socket: FakeWebSocket, tag: number) =>
  socket.sent.filter(f => f[0] === tag);

const requestIdOf = (frame: Uint8Array) =>
  new DataView(frame.buffer, frame.byteOffset).getUint16(1);

/** A complete UPDATE frame carrying a Loro snapshot, as the server builds it. */
const updateFrame = (requestId: number, subject: string, loro: Uint8Array) => {
  const s = new TextEncoder().encode(subject);
  const buf = new Uint8Array(6 + s.length + loro.length);
  const view = new DataView(buf.buffer);
  buf[0] = Tag.UPDATE;
  buf[1] = Flags.SNAPSHOT;
  view.setUint16(2, requestId);
  view.setUint16(4, s.length);
  buf.set(s, 6);
  buf.set(loro, 6 + s.length);

  return buf;
};

const signedCommit = (): Commit =>
  ({
    subject: 'did:ad:doc',
    set: { 'https://atomicdata.dev/properties/name': 'v1' },
    signer: 'did:ad:agent:alice',
    createdAt: 1,
    signature: 'sig-abc',
  }) as unknown as Commit;

async function connectedClient() {
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  const { store } = await testStore();
  // Keep the open handler's side effects (drain, drive sync, auth) out of
  // these frame-level tests.
  vi.spyOn(store, 'syncDirtyResources').mockResolvedValue(undefined);
  vi.spyOn(store, 'getDrive').mockReturnValue(undefined);
  const client = new WSClient('wss://example.com/ws', store);
  const socket = socketOf(client);
  socket.open();
  await Promise.resolve();

  return { client, socket, store };
}

WSClient.syncProbeDelayMs = 0;

describe('WSClient handshake', () => {
  const original = globalThis.WebSocket;

  afterEach(() => {
    globalThis.WebSocket = original;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([true, false])(
    'only trusts the local index if the last chunk was flushed (success = %s)',
    async success => {
      const { client, socket, store } = await connectedClient();
      const drive = 'atomic:workspace';
      const flush = vi.fn(async () => {
        if (!success) throw new Error('test flush failure');
      });
      store.setClientDb({
        isReady: true,
        waitForReady: async () => true,
        flush,
      } as unknown as ClientDbWorker);

      try {
        // A round whose SYNC_DIFF arrived and that has nothing to upload.
        store.startDriveSync(drive).uploads = 0;
        socket.receive(encodeSyncPush(drive, [], true));
        await vi.waitFor(() => assert(flush).toHaveBeenCalled());
        await Promise.resolve();
        assert(store.hasCompletedDriveSyncFor(drive)).toBe(success);
      } finally {
        client.close();
      }
    },
  );

  it('keeps a failed local write separate from another drive’s successful flush', async () => {
    const { client, socket, store } = await connectedClient();
    const first = 'atomic:first';
    const other = 'atomic:other';
    store.setClientDb({
      flush: async () => undefined,
    } as unknown as ClientDbWorker);
    store.startDriveSync(first).uploads = 0;
    store.startDriveSync(other).uploads = 0;
    vi.spyOn(store, 'applyDriveUpdate').mockRejectedValueOnce(
      new Error('put failed'),
    );
    socket.receive(
      encodeSyncPush(
        first,
        [{ subject: 'atomic:item', loroBytes: new Uint8Array() }],
        true,
      ),
    );
    socket.receive(encodeSyncPush(other, [], true));
    await vi.waitFor(() =>
      assert(store.hasCompletedDriveSyncFor(other)).toBe(true),
    );
    assert(store.hasCompletedDriveSyncFor(first)).toBe(false);
    assert(store.activeDriveSync(first)).toBeUndefined();
    client.close();
  });

  it('discards the previous worker’s late flush even after reattachment', async () => {
    const { client, socket, store } = await connectedClient();
    const drive = 'atomic:drive';
    const gate = Promise.withResolvers<void>();
    const db = {
      flush: vi.fn(() => gate.promise),
    } as unknown as ClientDbWorker;
    store.setClientDb(db);
    store.startDriveSync(drive).uploads = 0;
    socket.receive(encodeSyncPush(drive, [], true));
    await vi.waitFor(() => assert(db.flush).toHaveBeenCalled());
    store.setClientDb(undefined);
    store.setClientDb(db);
    const fresh = store.startDriveSync(drive);
    gate.resolve();
    await gate.promise;
    assert(store.activeDriveSync(drive)).toBe(fresh);
    client.close();
  });

  it('waits for each upload ACK and ignores an ACK after a refusal', async () => {
    const { client, socket, store } = await connectedClient();
    const drive = 'did:ad:drive';
    store.setDrive(drive);
    const bytes = new TextEncoder().encode(drive);
    const ack = new Uint8Array([Tag.SYNC_OK, 0, bytes.length, ...bytes]);
    const round = store.startDriveSync('atomic:drive');
    round.uploads = 2;
    socket.receive(ack);
    assert(store.hasCompletedDriveSyncFor(drive)).toBe(false);
    socket.receive(ack);
    assert(store.getSyncStatus().lastDriveSync?.drive).toBe(drive);
    store.startDriveSync(drive).uploads = 1;
    socket.receive(
      encodeError(
        0,
        ErrorCode.SYNC_REJECTED,
        'SYNC_PUSH rejected for drive atomic:drive: quota',
      ),
    );
    socket.receive(ack);
    assert(store.hasCompletedDriveSyncFor(drive)).toBe(false);
    assert(store.getSyncStatus().lastDriveSyncError?.drive).toBe(drive);
    client.close();
  });

  it('lets a new round skip the replies owed to an abandoned one', async () => {
    const { client, socket, store } = await connectedClient();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const drive = 'atomic:drive';
    vi.spyOn(store, 'getClientDb').mockReturnValue(undefined);
    vi.spyOn(store, 'computeDriveSyncState').mockResolvedValue({
      drive,
      driveHash: 'hash',
      peers: [],
      resources: { [drive]: [] },
    } as unknown as Awaited<ReturnType<typeof store.computeDriveSyncState>>);
    const internal = client as unknown as {
      sendSyncFrame: (drive: string, ...frames: Uint8Array[]) => void;
      startVVSync: (drive: string, explicit?: boolean) => Promise<void>;
    };
    const bytes = new TextEncoder().encode(drive);
    const ack = new Uint8Array([Tag.SYNC_OK, 0, bytes.length, ...bytes]);
    const rejected = encodeError(
      0,
      ErrorCode.SYNC_REJECTED,
      `SYNC_PUSH rejected for drive ${drive}: quota`,
    );

    // Round 1 uploads two chunks; the server refuses the first.
    const { signal } = (client as unknown as { connection: AbortController })
      .connection;
    store.startDriveSync(drive, { signal, skip: 0 }).uploads = 2;
    internal.sendSyncFrame(drive, new Uint8Array([0]), new Uint8Array([0]));
    socket.receive(rejected);
    assert(store.activeDriveSync(drive)).toBeUndefined();

    // Round 2 probes while the second chunk's reply is still on its way.
    await internal.startVVSync(drive, true);
    const round = store.activeDriveSync(drive)!;
    assert(round.skip).toBe(1);
    socket.receive(ack);
    assert(store.hasCompletedDriveSyncFor(drive)).toBe(false);
    assert(store.activeDriveSync(drive)).toBe(round);

    socket.receive(ack);
    assert(store.hasCompletedDriveSyncFor(drive)).toBe(true);

    // A late refusal is skipped the same way.
    internal.sendSyncFrame(drive, new Uint8Array([0]));
    await internal.startVVSync(drive, true);
    const next = store.activeDriveSync(drive)!;
    socket.receive(rejected);
    assert(store.activeDriveSync(drive)).toBe(next);
    assert(store.getSyncStatus().lastDriveSyncError).toBeUndefined();
    socket.receive(ack);
    assert(store.activeDriveSync(drive)).toBeUndefined();
    assert(store.hasCompletedDriveSyncFor(drive)).toBe(true);
    client.close();
  });

  it.each([
    'atomic:workspace',
    'did:ad:workspace',
    'https://example.com/drive',
  ])('attributes a rejected sync to the complete subject %s', async drive => {
    const { client, socket, store } = await connectedClient();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    store.startDriveSync(drive);
    const failed = vi.spyOn(store, 'failDriveSync');
    const message = `SYNC_PUSH rejected for drive ${drive}: not enrolled`;
    socket.receive(encodeError(0, ErrorCode.SYNC_REJECTED, message));
    await vi.waitFor(() =>
      assert(failed).toHaveBeenCalledWith(
        drive,
        message,
        ErrorCode.SYNC_REJECTED,
      ),
    );
    client.close();
  });

  it('ends the matching sync on a refused probe, but not a refused subscription', async ({
    expect,
  }) => {
    const { client, socket, store } = await connectedClient();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    store.startDriveSync('atomic:drive');
    const refuse = (message: string) =>
      socket.receive(encodeError(0, ErrorCode.UNAUTHORIZED_READ, message));
    refuse('SUBSCRIBE refused for did:ad:drive: denied');
    expect(store.getSyncStatus().syncingDrives).toEqual(['atomic:drive']);
    refuse('SYNC refused for did:ad:drive: denied');
    expect(store.getSyncStatus().syncingDrives).toEqual([]);
    expect(store.getSyncStatus().syncInProgress).toBe(false);
    expect(store.getSyncStatus().lastDriveSyncError?.message).toBe(
      'SYNC refused for did:ad:drive: denied',
    );
    client.close();
  });

  it('merges unsolicited snapshots as subscription pushes', async ({
    expect,
  }) => {
    const { client, socket, store } = await connectedClient();
    const apply = vi.spyOn(store, 'applyIncoming').mockReturnValue('deduped');
    const push = updateFrame(0, 'did:ad:a', new Uint8Array());
    push[1] |= Flags.PUSH;
    socket.receive(push);
    const [change] = apply.mock.calls[0];
    expect(change.source).toBe('ws-sub-push');
    expect(change.replaceLoroDocsFromRemote).toBeFalsy();
    client.close();
  });

  it('cancels outstanding GET, GET_MANY and COMMIT requests on close', async ({
    expect,
  }) => {
    const { client, socket } = await connectedClient();
    vi.spyOn(client, 'authenticate').mockResolvedValue(undefined);
    socket.receive(encodeAuthOk(['get-many']));
    const requests = [
      client.fetch('did:ad:a'),
      client.fetchMany(['did:ad:b', 'did:ad:c']),
      client.postCommit(signedCommit()),
    ];
    await Promise.resolve();

    for (const tag of [Tag.GET, Tag.GET_MANY, Tag.COMMIT]) {
      expect(framesWithTag(socket, tag)).toHaveLength(1);
    }

    client.close();

    for (const request of requests) {
      await expect(request).rejects.toBeInstanceOf(RequestCancelledError);
    }

    await expect(requests[0]).rejects.toBeInstanceOf(RetiredReadError);
    await expect(requests[1]).rejects.toBeInstanceOf(RetiredReadError);
    await expect(requests[2]).rejects.not.toBeInstanceOf(RetiredReadError);
  });

  it('tells the wait for AUTH, the wait for the answer and what came ahead of it apart', async ({
    expect,
  }) => {
    // Production, 21 Dec 2026: GETs took 6 s (up to 38 s) in the browser
    // while the server answered them in 16 ms. Whether that was the socket's
    // handshake, other frames ahead of the answer or this page being busy
    // could not be told from one number.
    const { client, socket, store } = await connectedClient();
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    let authed!: () => void;
    vi.spyOn(client, 'authenticate').mockImplementation(
      () => new Promise<void>(resolve => (authed = resolve)),
    );
    const telemetry = (
      globalThis as unknown as {
        __atomicClientTelemetry: {
          aggregator: { drain(m: object): { slow: object[] } | undefined };
        };
      }
    ).__atomicClientTelemetry.aggregator;
    telemetry.drain({});

    const subject = 'did:ad:slow';
    const read = client.fetch(subject);
    now += 400;
    authed();
    await vi.waitFor(() =>
      expect(framesWithTag(socket, Tag.GET)).toHaveLength(1),
    );
    const [get] = framesWithTag(socket, Tag.GET);

    // A drive pull's chunks arrive first.
    now += 2000;
    socket.receive(new Uint8Array(200 * 1024).fill(0xff));
    now += 3000;
    const doc = new LoroLoader.Loro.LoroDoc();
    doc.getMap('properties').set('https://atomicdata.dev/properties/name', 'x');
    doc.commit();
    socket.receive(
      updateFrame(requestIdOf(get), subject, doc.export({ mode: 'snapshot' })),
    );
    await read;

    const slow = telemetry.drain({})!.slow;
    expect(slow).toContainEqual({
      k: 'resource.fetch',
      ms: 5400,
      wait: 400,
      server: 5000,
      local: 0,
      behind: 200,
    });
    void store;
    client.close();
  });

  it('reads over HTTP while the server streams a drive pull to the socket', async ({
    expect,
  }) => {
    // The server writes a whole pull at once and the socket delivers in
    // order: a GET sent meanwhile is answered after the last chunk. Against
    // a real server behind a 1 MB/s link that GET timed out after 10 s.
    const { client, socket, store } = await connectedClient();
    vi.spyOn(client, 'authenticate').mockResolvedValue(undefined);
    vi.spyOn(store, 'getWebSocketForSubject').mockReturnValue(client);
    const name = 'https://atomicdata.dev/properties/name';
    const http = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ '@id': 'did:ad:beside', [name]: 'Via HTTP' }),
          { status: 200, headers: { 'Content-Type': 'application/ad+json' } },
        ),
    );
    store.injectFetch(http as unknown as typeof fetch);
    const drive = 'atomic:workspace';

    socket.receive(encodeSyncDiff(drive, { push: ['atomic:a', 'atomic:b'] }));
    expect(client.receivingPull).toBe(true);

    const beside = await store.fetchResourceFromServer('did:ad:beside');
    expect(framesWithTag(socket, Tag.GET)).toHaveLength(0);
    expect(http).toHaveBeenCalled();
    expect(beside.get(name)).toBe('Via HTTP');

    // The last chunk ends the pull: reads use the socket again.
    socket.receive(encodeSyncPush(drive, [], true));
    expect(client.receivingPull).toBe(false);
    void store.fetchResourceFromServer('did:ad:after').catch(() => undefined);
    await vi.waitFor(() =>
      expect(framesWithTag(socket, Tag.GET)).toHaveLength(1),
    );
    client.close();
  });

  it('does not hold reads back for a pull of nothing', async ({ expect }) => {
    const { client, socket } = await connectedClient();
    socket.receive(encodeSyncDiff('atomic:workspace', { pull: ['atomic:a'] }));
    expect(client.receivingPull).toBe(false);
    client.close();
  });

  it('refetches an unanswered GET on reconnect without exposing the subject in the error', async ({
    expect,
  }) => {
    await LoroLoader.initializeLoro();
    const { client, socket, store } = await connectedClient();
    vi.spyOn(client, 'authenticate').mockResolvedValue(undefined);
    vi.spyOn(store, 'getWebSocketForSubject').mockReturnValue(client);
    vi.useFakeTimers();

    const subject = 'atomic:private-document';
    const read = store.getResource(subject);
    await vi.advanceTimersByTimeAsync(10_000);
    const failed = await read;
    expect(failed.loading).toBe(false);
    expect(failed.error).toMatchObject({
      type: ErrorType.Transport,
      message: 'Timed out waiting for the resource to load.',
    });

    // The reconnect pass retries transport errors and skips server refusals.
    store.refetchOfflineErroredResources();
    await vi.advanceTimersByTimeAsync(0);
    const gets = framesWithTag(socket, Tag.GET);
    expect(gets).toHaveLength(2);
    const doc = new LoroLoader.Loro.LoroDoc();
    const name = 'https://atomicdata.dev/properties/name';
    doc.getMap('properties').set(name, 'Recovered');
    doc.commit();
    socket.receive(
      updateFrame(
        requestIdOf(gets[1]),
        subject,
        doc.export({ mode: 'snapshot' }),
      ),
    );
    const recovered = await store.getResource(subject);
    expect(recovered.error).toBeUndefined();
    expect(recovered.get(name)).toBe('Recovered');
    client.close();
  });

  it('opens a resource whose answer arrives after the GET timed out', async ({
    expect,
  }) => {
    await LoroLoader.initializeLoro();
    const { client, socket, store } = await connectedClient();
    vi.spyOn(client, 'authenticate').mockResolvedValue(undefined);
    vi.spyOn(store, 'getWebSocketForSubject').mockReturnValue(client);
    vi.useFakeTimers();

    const subject = 'atomic:slow-document';
    const read = store.getResource(subject);
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await read).error).toMatchObject({ type: ErrorType.Transport });

    const notified = vi.fn();
    store.subscribe(subject, notified);
    const [get] = framesWithTag(socket, Tag.GET);
    const doc = new LoroLoader.Loro.LoroDoc();
    const name = 'https://atomicdata.dev/properties/name';
    doc.getMap('properties').set(name, 'Late');
    doc.commit();
    socket.receive(
      updateFrame(requestIdOf(get), subject, doc.export({ mode: 'snapshot' })),
    );

    const resource = store.getResourceLoading(subject);
    expect(resource.error).toBeUndefined();
    expect(resource.loading).toBe(false);
    expect(resource.get(name)).toBe('Late');
    expect(notified).toHaveBeenCalled();
    client.close();
  });

  it('keeps a "not found" across a reconnect until it is asked again', async ({
    expect,
  }) => {
    await LoroLoader.initializeLoro();
    const { client, socket, store } = await connectedClient();
    vi.spyOn(client, 'authenticate').mockResolvedValue(undefined);
    vi.spyOn(store, 'getWebSocketForSubject').mockReturnValue(client);

    const subject = 'atomic:not-synced-yet';
    const read = store.getResource(subject);
    await vi.waitFor(() =>
      expect(framesWithTag(socket, Tag.GET)).toHaveLength(1),
    );
    socket.receive(
      encodeError(
        requestIdOf(framesWithTag(socket, Tag.GET)[0]),
        ErrorCode.UNKNOWN,
        `Resource not found. DID Resource ${subject} not found locally`,
      ),
    );
    expect((await read).error).toMatchObject({ type: ErrorType.NotFound });

    // This pass repeats transport errors only; the app's page asks again.
    store.refetchOfflineErroredResources();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(framesWithTag(socket, Tag.GET)).toHaveLength(1);

    const again = store.fetchResourceFromServer(subject);
    expect(store.getResourceLoading(subject).loading).toBe(false);
    await vi.waitFor(() =>
      expect(framesWithTag(socket, Tag.GET)).toHaveLength(2),
    );
    const doc = new LoroLoader.Loro.LoroDoc();
    const name = 'https://atomicdata.dev/properties/name';
    doc.getMap('properties').set(name, 'Synced');
    doc.commit();
    socket.receive(
      updateFrame(
        requestIdOf(framesWithTag(socket, Tag.GET)[1]),
        subject,
        doc.export({ mode: 'snapshot' }),
      ),
    );
    await again;
    expect(store.getResourceLoading(subject).error).toBeUndefined();
    expect(store.getResourceLoading(subject).get(name)).toBe('Synced');
    client.close();
  });

  it('shows a refusal that arrives after the GET timed out', async ({
    expect,
  }) => {
    const { client, socket, store } = await connectedClient();
    vi.spyOn(client, 'authenticate').mockResolvedValue(undefined);
    vi.spyOn(store, 'getWebSocketForSubject').mockReturnValue(client);
    vi.useFakeTimers();

    // A slow request ahead of it on the server held the answer past the
    // client's deadline (atomicdata.dev, Dec 2026: a private collection
    // member said "Could not reach the server" for good).
    const subject = 'https://example.com/private';
    const failed = await (async () => {
      const read = store.getResource(subject);
      await vi.advanceTimersByTimeAsync(10_000);

      return read;
    })();
    expect(failed.error).toMatchObject({ type: ErrorType.Transport });

    const [get] = framesWithTag(socket, Tag.GET);
    socket.receive(
      encodeError(
        requestIdOf(get),
        ErrorCode.UNKNOWN,
        'Unauthorized. This resource is not publicly readable. Try signing in',
      ),
    );

    const resource = store.getResourceLoading(subject);
    expect(resource.loading).toBe(false);
    expect(resource.error).toMatchObject({ type: ErrorType.Unauthorized });
    client.close();
  });

  it('does not take a late GET refusal for a reused request id', async ({
    expect,
  }) => {
    const { client, socket, store } = await connectedClient();
    vi.spyOn(client, 'authenticate').mockResolvedValue(undefined);
    vi.spyOn(store, 'getWebSocketForSubject').mockReturnValue(client);
    vi.useFakeTimers();

    const subject = 'https://example.com/slow';
    const read = store.getResource(subject);
    await vi.advanceTimersByTimeAsync(10_000);
    await read;
    const [get] = framesWithTag(socket, Tag.GET);
    // The id counter wraps; a later request may carry the same id.
    (client as unknown as { nextRequestId: number }).nextRequestId =
      requestIdOf(get);
    const other = store.getResource('https://example.com/other');
    await vi.advanceTimersByTimeAsync(0);
    socket.receive(
      encodeError(requestIdOf(get), ErrorCode.UNKNOWN, 'Resource not found.'),
    );
    expect((await other).error).toMatchObject({ type: ErrorType.NotFound });
    expect(store.getResourceLoading(subject).error).toMatchObject({
      type: ErrorType.Transport,
    });
    client.close();
  });

  it.each(['single', 'get-many', 'fallback'] as const)(
    'retires the %s read without a resource error when switching nodes',
    async kind => {
      const { client, socket, store } = await connectedClient();
      vi.spyOn(client, 'authenticate').mockResolvedValue(undefined);
      vi.spyOn(store, 'getWebSocketForSubject').mockReturnValue(client);
      if (kind === 'get-many') socket.receive(encodeAuthOk(['get-many']));

      const subject = 'atomic:sidebar-child';
      const first =
        kind === 'single'
          ? store.getResource(subject)
          : store.getResources([subject]);
      const tag = kind === 'get-many' ? Tag.GET_MANY : Tag.GET;
      await vi.waitFor(() =>
        assert(framesWithTag(socket, tag)).toHaveLength(1),
      );

      // The sidebar and the activity list can both be waiting on the same
      // read. Neither should ever render the cancelled socket as an error.
      const fetch = vi.spyOn(store, 'fetchResourceFromServer');
      const pending = store.getResourceLoading(subject);

      if (kind !== 'single') {
        await vi.waitFor(() => assert(fetch).toHaveBeenCalledOnce());
      }

      const errors: Error[] = [];
      const unsubscribe = store.subscribe(subject, resource => {
        if (resource.error) errors.push(resource.error);
      });
      const second = store.getResource(subject);
      const results = Promise.allSettled([first, second]);

      client.close();

      for (const result of await results) {
        assert(result).toMatchObject({
          status: 'rejected',
          reason: assert.any(RetiredReadError),
        });
      }

      assert(errors).toEqual([]);
      assert(pending.error).toBeUndefined();
      assert(store.resources.has(subject)).toBe(false);
      assert(store.isDestroyed(subject)).toBe(false);
      unsubscribe();

      // No automatic replay of a departed drive's children. Only a fresh
      // lookup may ask the current node for this subject.
      store.refetchOfflineErroredResources();
      assert(fetch).toHaveBeenCalledTimes(kind === 'single' ? 0 : 1);
      store.setServerConnected(true);
      store.injectFetch(
        async () =>
          new Response(
            JSON.stringify({
              '@id': subject,
              'https://atomicdata.dev/properties/name': 'Current',
            }),
            { headers: { 'Content-Type': 'application/ad+json' } },
          ),
      );
      const fresh = await store.getResource(subject);
      assert(fresh.get('https://atomicdata.dev/properties/name')).toBe(
        'Current',
      );
    },
  );

  it.each([false, true])(
    'the new host can start a GET immediately on handoff (setLoading: %s)',
    async setLoading => {
      const { client, socket, store } = await connectedClient();
      vi.spyOn(client, 'authenticate').mockResolvedValue(undefined);
      const sockets = (
        store as unknown as { webSockets: Map<string, WSClient> }
      ).webSockets;
      sockets.set(store.getServerUrl(), client);
      const subject = 'atomic:team-drive';
      const pending = store.getResourceLoading(subject);
      await vi.waitFor(() =>
        assert(framesWithTag(socket, Tag.GET)).toHaveLength(1),
      );

      const reply = Promise.withResolvers<Response>();
      const fetch = vi.fn(async () => reply.promise);
      store.injectFetch(fetch);
      store.setServerUrl('https://new.example');
      const fresh = store.fetchResourceFromServer(subject, {
        noWebSocket: true,
        setLoading,
      });
      const result = Promise.allSettled([fresh]);
      await vi.waitFor(() => assert(fetch).toHaveBeenCalledOnce());
      assert(store.resources.get(subject)).toBe(pending);
      assert(pending.error).toBeUndefined();
      reply.resolve(
        new Response(
          JSON.stringify({
            '@id': subject,
            'https://atomicdata.dev/properties/name': 'Current',
          }),
          { headers: { 'Content-Type': 'application/ad+json' } },
        ),
      );
      assert((await result)[0]).toEqual({
        status: 'fulfilled',
        value: pending,
      });
      assert(pending.isReady()).toBe(true);
    },
  );

  it('does not replace a fresh collection member with a late cancelled GET', async () => {
    const { client, socket, store } = await connectedClient();
    vi.spyOn(client, 'authenticate').mockResolvedValue(undefined);
    vi.spyOn(store, 'getWebSocketForSubject').mockReturnValue(client);
    const subject = 'atomic:preloaded';
    const pending = store.getResourceLoading(subject);
    await vi.waitFor(() =>
      assert(framesWithTag(socket, Tag.GET)).toHaveLength(1),
    );
    client.close();
    const current = new Resource(subject);
    current.loading = false;
    store.addResource(current, { skipCommitCompare: true });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert(store.getResourceLoading(subject)).toBe(pending);
    assert(pending.isReady()).toBe(true);
    assert(pending.error).toBeUndefined();
  });

  it('cancels authentication when closed while awaiting the server challenge', async ({
    expect,
  }) => {
    const { client, socket } = await connectedClient();
    const authentication = client.authenticate();
    const rejected = expect(authentication).rejects.toThrow(/closed/i);
    await Promise.resolve();
    client.close();
    await rejected;
    expect(framesWithTag(socket, Tag.AUTH)).toHaveLength(0);
  });

  it('settles authentication immediately when closed during signing', async ({
    expect,
  }) => {
    const { client, socket, store } = await connectedClient();
    socket.receive(encodeChallenge('delayed-signature'));
    let finish!: (signature: string) => void;
    const signing = vi
      .spyOn(store.getAgent()!, 'createSignature')
      .mockImplementation(
        () =>
          new Promise(resolve => {
            finish = resolve;
          }),
      );
    let cancelled = false;
    const authentication = client.authenticate().catch(() => {
      cancelled = true;
    });
    await vi.waitFor(() => expect(signing).toHaveBeenCalled());
    client.close();

    try {
      await vi.waitFor(() => expect(cancelled).toBe(true), { timeout: 200 });
    } finally {
      finish('late-signature');
      await authentication;
    }

    expect(framesWithTag(socket, Tag.AUTH)).toHaveLength(0);
  });

  it('does not warn or subscribe when closed before index-status authentication completes', async ({
    expect,
  }) => {
    const { client, socket } = await connectedClient();
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    client.subscribeIndexStatus('did:ad:drive');
    client.close();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(
      socket.sent.some(frame =>
        new TextDecoder().decode(frame).startsWith('SUBSCRIBE_INDEX_STATUS'),
      ),
    ).toBe(false);
    expect(warning).not.toHaveBeenCalled();
  });

  it('a replaced socket cannot mark the new connection offline on its late close', async ({
    expect,
  }) => {
    const { client, socket, store } = await connectedClient();
    // Match the primary origin checked by reportConnected.
    vi.spyOn(store, 'getServerUrl').mockReturnValue('https://example.com');
    client.close();
    store.setServerConnected(true);
    socket.fire('close', { code: 1000, reason: '', wasClean: true });
    expect(store.serverConnected).toBe(true);
  });

  it.each([
    ['Resource not found. did:ad:missing', ErrorType.NotFound],
    ['Unauthorized. did:ad:private', ErrorType.Unauthorized],
    ['Storage unavailable', ErrorType.Server],
  ])('classifies legacy GET errors: %s', async (message, errorType) => {
    const { expect } = await import('vitest');
    const { client, socket } = await connectedClient();
    vi.spyOn(client, 'authenticate').mockResolvedValue(undefined);
    const result = client.fetch('did:ad:missing');
    const rejected = expect(result).rejects.toMatchObject({ type: errorType });
    await vi.waitFor(() =>
      expect(framesWithTag(socket, Tag.GET)).toHaveLength(1),
    );
    const frame = framesWithTag(socket, Tag.GET)[0];
    const requestId = requestIdOf(frame);
    socket.receive(encodeError(requestId, ErrorCode.UNKNOWN, message));
    await rejected;
    client.close();
  });

  it('introduces itself with a HELLO listing its capabilities on open', async ({
    expect,
  }) => {
    const { client, socket } = await connectedClient();

    const hellos = framesWithTag(socket, Tag.HELLO);
    expect(hellos).toHaveLength(1);
    expect(decodeHelloCaps(hellos[0].subarray(1))).toEqual([
      ...CLIENT_CAPABILITIES,
    ]);
    client.close();
  });

  it('does not send presence until the current identity is authenticated', async ({
    expect,
  }) => {
    const { client, socket } = await connectedClient();
    socket.receive(encodeChallenge('presence-test'));
    client.subscribePresence('did:ad:drive');
    client.sendPresenceUpdate('did:ad:drive', new Uint8Array([1]));
    const presenceSubscriptions = () =>
      socket.sent.filter(frame =>
        new TextDecoder().decode(frame).startsWith('PRESENCE_SUBSCRIBE '),
      );
    await vi.waitFor(() =>
      expect(framesWithTag(socket, Tag.AUTH)).toHaveLength(1),
    );
    expect(presenceSubscriptions()).toHaveLength(0);
    expect(framesWithTag(socket, Tag.EPHEMERAL)).toHaveLength(0);
    socket.receive(encodeAuthOk([]));
    await vi.waitFor(() => expect(presenceSubscriptions()).toHaveLength(1));
    client.sendPresenceUpdate('did:ad:drive', new Uint8Array([2]));
    expect(framesWithTag(socket, Tag.EPHEMERAL)).toHaveLength(1);
    client.close();
  });

  /** Frames in send order, reduced to what the presence ordering needs. */
  const presenceFrames = (socket: FakeWebSocket) =>
    socket.sent
      .filter(
        frame =>
          frame[0] === Tag.EPHEMERAL ||
          new TextDecoder().decode(frame).startsWith('PRESENCE_SUBSCRIBE '),
      )
      .map(frame =>
        frame[0] === Tag.EPHEMERAL
          ? `update:${[...(decodeEphemeral(frame.subarray(1))?.payload ?? [])]}`
          : 'subscribe',
      );

  it('puts PRESENCE_SUBSCRIBE before a presence update sent right after it', async ({
    expect,
  }) => {
    const { client, socket } = await connectedClient();
    socket.receive(encodeChallenge('presence-order'));
    const auth = client.authenticate();
    await vi.waitFor(() =>
      expect(framesWithTag(socket, Tag.AUTH)).toHaveLength(1),
    );
    socket.receive(encodeAuthOk([]));
    await auth;

    client.subscribePresence('did:ad:drive');
    client.sendPresenceUpdate('did:ad:drive', new Uint8Array([1]));
    client.sendPresenceUpdate('did:ad:drive', new Uint8Array([2]));
    await vi.waitFor(() =>
      expect(presenceFrames(socket)).toEqual([
        'subscribe',
        'update:1',
        'update:2',
      ]),
    );
    // Once subscribed, updates go straight out.
    client.sendPresenceUpdate('did:ad:drive', new Uint8Array([3]));
    expect(presenceFrames(socket).at(-1)).toBe('update:3');
    client.close();
  });

  it('subscribes before the rebroadcast that follows authentication', async ({
    expect,
  }) => {
    const { client, socket, store } = await connectedClient();
    vi.spyOn(store, 'getPresenceSubjects').mockReturnValue(['did:ad:drive']);
    vi.spyOn(store, '__rebroadcastPresence').mockImplementation(() =>
      client.sendPresenceUpdate('did:ad:drive', new Uint8Array([7])),
    );
    socket.receive(encodeChallenge('presence-reconnect'));
    const auth = client.authenticate();
    await vi.waitFor(() =>
      expect(framesWithTag(socket, Tag.AUTH)).toHaveLength(1),
    );
    socket.receive(encodeAuthOk([]));
    await auth;
    await vi.waitFor(() =>
      expect(presenceFrames(socket)).toEqual(['subscribe', 'update:7']),
    );
    client.close();
  });

  it('drops a held presence update when the subscription is withdrawn', async ({
    expect,
  }) => {
    const { client, socket } = await connectedClient();
    socket.receive(encodeChallenge('presence-withdrawn'));
    const auth = client.authenticate();
    await vi.waitFor(() =>
      expect(framesWithTag(socket, Tag.AUTH)).toHaveLength(1),
    );
    socket.receive(encodeAuthOk([]));
    await auth;

    client.subscribePresence('did:ad:drive');
    client.sendPresenceUpdate('did:ad:drive', new Uint8Array([1]));
    client.unsubscribePresence('did:ad:drive');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(presenceFrames(socket)).not.toContain('update:1');
    client.close();
  });

  it('signs the AUTH proof for `{origin}#{nonce}` once a CHALLENGE arrived', async ({
    expect,
  }) => {
    const { client, socket } = await connectedClient();
    socket.receive(encodeChallenge('0badf00d'));
    expect(client.challengeNonce).toBe('0badf00d');

    const auth = client.authenticate();
    await vi.waitFor(() =>
      expect(framesWithTag(socket, Tag.AUTH)).toHaveLength(1),
    );
    const payload = JSON.parse(
      new TextDecoder().decode(framesWithTag(socket, Tag.AUTH)[0].subarray(1)),
    );
    expect(
      payload['https://atomicdata.dev/properties/auth/requestedSubject'],
    ).toBe('https://example.com#0badf00d');

    socket.receive(encodeAuthOk(['canonical-scheme', 'commit-ok-slim']));
    await auth;
    expect(client.serverCapabilities).toEqual([
      'canonical-scheme',
      'commit-ok-slim',
    ]);
    client.close();
  });

  it('falls back to a timestamp-only proof when no CHALLENGE comes', async ({
    expect,
  }) => {
    vi.useFakeTimers();
    const { client, socket } = await connectedClient();

    const auth = client.authenticate();
    // The client waits briefly for the nonce, then signs the bare origin.
    await vi.advanceTimersByTimeAsync(400);
    await vi.waitFor(() =>
      expect(framesWithTag(socket, Tag.AUTH)).toHaveLength(1),
    );
    const payload = JSON.parse(
      new TextDecoder().decode(framesWithTag(socket, Tag.AUTH)[0].subarray(1)),
    );
    expect(
      payload['https://atomicdata.dev/properties/auth/requestedSubject'],
    ).toBe('https://example.com');

    socket.receive(encodeAuthOk([]));
    await auth;
    client.close();
  });
});

describe('WSClient drive sync probe', () => {
  const original = globalThis.WebSocket;

  afterEach(() => {
    globalThis.WebSocket = original;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('does not send a sync probe computed for a previous identity', async ({
    expect,
  }) => {
    const { client, socket, store } = await connectedClient();
    vi.spyOn(store, 'computeDriveSyncState').mockImplementation(async () => {
      store.setAgent(undefined);

      return {
        drive: 'did:ad:drive',
        driveHash: 'hash',
        peers: [],
        resources: {},
      } as never;
    });
    await (
      client as unknown as { startVVSync: (drive: string) => Promise<void> }
    ).startVVSync('did:ad:drive');
    expect(framesWithTag(socket, Tag.SYNC)).toHaveLength(0);
    client.close();
  });

  it('does not import or index in the background in server-only mode', async ({
    expect,
  }) => {
    const { client, store } = await connectedClient();
    const indexPendingSearch = vi.fn();
    const importEnvelopes = vi.fn();
    vi.spyOn(store, 'getClientDb').mockReturnValue({
      initError: new Error('no Web Locks'),
      indexPendingSearch,
      importEnvelopes,
    } as never);
    const internals = client as unknown as {
      pendingEnvelopes: Array<{ subject: string; json: string }>;
      drainBackground: () => Promise<void>;
    };
    internals.pendingEnvelopes = [{ subject: 'did:ad:x', json: '{}' }];
    await internals.drainBackground();
    expect(indexPendingSearch).not.toHaveBeenCalled();
    expect(importEnvelopes).not.toHaveBeenCalled();
    expect(internals.pendingEnvelopes).toHaveLength(0);
    client.close();
  });

  it.each([20_000, 40_000])(
    'keeps background envelopes and search work until the database opens at %ims',
    async delay => {
      const { client, store } = await connectedClient();
      vi.useFakeTimers();
      const listeners = new Set<(open: boolean) => void>();
      const db = {
        isOpen: false,
        initError: new Error('own database has not finished opening'),
        isOpeningInBackground: true,
        onOpenStateChange: (listener: (open: boolean) => void) => {
          listeners.add(listener);

          return () => listeners.delete(listener);
        },
        importEnvelopes: vi.fn(async () => {}),
        indexPendingSearch: vi.fn(async () => 0),
      };
      vi.spyOn(store, 'getClientDb').mockReturnValue(db as never);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const internals = client as unknown as {
        queueEnvelopeImport: (
          rows: Array<{ subject: string; json: string }>,
        ) => void;
        pendingEnvelopes: Array<{ subject: string; json: string }>;
        drainBackground: () => Promise<void>;
      };
      const rows = [{ subject: 'atomic:pending-envelope', json: '{}' }];
      internals.queueEnvelopeImport(rows);
      await internals.drainBackground();
      assert(internals.pendingEnvelopes).toEqual(rows);
      assert(db.importEnvelopes).not.toHaveBeenCalled();
      assert(db.indexPendingSearch).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(delay);
      db.isOpen = true;
      db.initError = undefined as never;
      for (const listener of [...listeners]) listener(true);
      await vi.advanceTimersByTimeAsync(2500);
      assert(db.importEnvelopes).toHaveBeenCalledExactlyOnceWith(rows);
      assert(db.indexPendingSearch).toHaveBeenCalledOnce();
      assert(internals.pendingEnvelopes).toHaveLength(0);
      assert(warn).not.toHaveBeenCalled();
      client.close();
      assert(listeners.size).toBe(0);
    },
  );

  it.each(['database', 'identity', 'socket'] as const)(
    'does not replay deferred background work into a replaced %s',
    async replacement => {
      const { client, store } = await connectedClient();
      vi.useFakeTimers();
      const listeners = new Set<(open: boolean) => void>();
      const db = {
        isOpen: false,
        onOpenStateChange: (listener: (open: boolean) => void) => {
          listeners.add(listener);

          return () => listeners.delete(listener);
        },
        importEnvelopes: vi.fn(async () => {}),
        indexPendingSearch: vi.fn(async () => 0),
      };
      const getDb = vi.spyOn(store, 'getClientDb').mockReturnValue(db as never);
      const getAgent = vi.spyOn(store, 'getAgent').mockReturnValue(undefined);
      const internals = client as unknown as {
        queueEnvelopeImport: (
          rows: Array<{ subject: string; json: string }>,
        ) => void;
        drainBackground: () => Promise<void>;
      };
      internals.queueEnvelopeImport([{ subject: 'atomic:old', json: '{}' }]);
      const draining = internals.drainBackground();
      await vi.advanceTimersByTimeAsync(500);
      await draining;
      if (replacement === 'database')
        getDb.mockReturnValue({ isOpen: true } as never);
      if (replacement === 'identity')
        getAgent.mockReturnValue({ subject: 'atomic:agent:new' } as never);
      if (replacement === 'socket') client.close();
      db.isOpen = true;
      for (const listener of [...listeners]) listener(true);
      await vi.advanceTimersByTimeAsync(2500);
      assert(db.importEnvelopes).not.toHaveBeenCalled();
      assert(db.indexPendingSearch).not.toHaveBeenCalled();
      client.close();
      assert(listeners.size).toBe(0);
    },
  );

  it('does not retain an already-terminal database open or subscribe after its failure event', async () => {
    const { client, store } = await connectedClient();
    const error = new Error('OPFS open failed');
    const db = {
      openState: 'unavailable',
      isOpen: false,
      initError: error,
      onOpenStateChange: vi.fn(),
      importEnvelopes: vi.fn(),
      indexPendingSearch: vi.fn(),
    };
    vi.spyOn(store, 'getClientDb').mockReturnValue(db as never);
    const internals = client as unknown as {
      queueEnvelopeImport: (
        rows: Array<{ subject: string; json: string }>,
      ) => void;
      drainBackground: () => Promise<void>;
      pendingEnvelopes: unknown[];
    };
    internals.queueEnvelopeImport([
      { subject: 'atomic:unavailable', json: '{}' },
    ]);
    await internals.drainBackground();
    assert(db.onOpenStateChange).not.toHaveBeenCalled();
    assert(db.importEnvelopes).not.toHaveBeenCalled();
    assert(db.indexPendingSearch).not.toHaveBeenCalled();
    assert(internals.pendingEnvelopes).toHaveLength(0);
    // The genuine init error remains available to storage diagnostics.
    assert(store.getClientDb()?.initError).toBe(error);
    client.close();
  });

  it('runs work queued while a slow background search pass is finishing', async () => {
    const { client, store } = await connectedClient();
    vi.useFakeTimers();
    const indexed = Promise.withResolvers<number>();
    const db = {
      isOpen: true,
      importEnvelopes: vi.fn(async () => {}),
      indexPendingSearch: vi
        .fn(async () => 0)
        .mockReturnValueOnce(indexed.promise),
    };
    vi.spyOn(store, 'getClientDb').mockReturnValue(db as never);
    const internals = client as unknown as {
      queueEnvelopeImport: (
        rows: Array<{ subject: string; json: string }>,
      ) => void;
      drainBackground: () => Promise<void>;
    };
    const running = internals.drainBackground();
    await vi.advanceTimersByTimeAsync(100);
    assert(db.indexPendingSearch).toHaveBeenCalledOnce();
    const rows = [{ subject: 'atomic:arrived-during-index', json: '{}' }];
    internals.queueEnvelopeImport(rows);
    await vi.advanceTimersByTimeAsync(2500);
    indexed.resolve(0);
    await running;
    await vi.advanceTimersByTimeAsync(2500);
    assert(db.importEnvelopes).toHaveBeenCalledExactlyOnceWith(rows);
    assert(db.indexPendingSearch).toHaveBeenCalledTimes(2);
    client.close();
  });

  it('keeps genuine indexing failures visible after the database opens', async () => {
    const { client, store } = await connectedClient();
    const error = new Error('index disk full');
    const db = {
      isOpen: true,
      indexPendingSearch: vi.fn(async () => {
        throw error;
      }),
    };
    vi.spyOn(store, 'getClientDb').mockReturnValue(db as never);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await (
      client as unknown as { drainBackground: () => Promise<void> }
    ).drainBackground();
    assert(warn).toHaveBeenCalledExactlyOnceWith(
      '[WS] search indexing failed:',
      error,
    );
    client.close();
  });

  it('does not send a sync probe after the socket closes during computation', async ({
    expect,
  }) => {
    const { client, socket, store } = await connectedClient();
    vi.spyOn(store, 'computeDriveSyncState').mockImplementation(async () => {
      expect(store.getSyncStatus().syncingDrives).toEqual(['atomic:drive']);
      socket.readyState = 3;

      return {
        drive: 'did:ad:drive',
        driveHash: 'hash',
        peers: [],
        resources: {},
      } as never;
    });
    await (
      client as unknown as { startVVSync: (drive: string) => Promise<void> }
    ).startVVSync('did:ad:drive');
    expect(framesWithTag(socket, Tag.SYNC)).toHaveLength(0);
    expect(store.getSyncStatus().syncingDrives).toEqual([]);
    client.close();
  });

  it('does not revive an old sync computation when the same client reconnects', async ({
    expect,
  }) => {
    const { client, socket, store } = await connectedClient();
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(store, 'getAgent').mockReturnValue(undefined);
    let finish!: (
      value: Awaited<ReturnType<typeof store.computeDriveSyncState>>,
    ) => void;
    vi.spyOn(store, 'computeDriveSyncState').mockImplementation(
      () =>
        new Promise(resolve => {
          finish = resolve;
        }),
    );
    const pending = (
      client as unknown as { startVVSync: (drive: string) => Promise<void> }
    ).startVVSync('did:ad:drive');
    await vi.advanceTimersByTimeAsync(0);
    socket.close();
    socket.fire('close', { code: 1006, reason: '', wasClean: false });
    await vi.advanceTimersByTimeAsync(1000);
    const replacement = socketOf(client);
    replacement.open();
    finish({
      drive: 'did:ad:drive',
      driveHash: 'old',
      peers: [],
      resources: {},
    } as never);
    await pending;
    expect(replacement).not.toBe(socket);
    expect(framesWithTag(replacement, Tag.SYNC)).toHaveLength(0);
    client.close();
  });

  it.each(['identity change', 'disconnect'])(
    'does not answer SYNC_RESEND after %s',
    async reason => {
      const expect = assert;
      const { client, socket, store } = await connectedClient();
      socket.receive(encodeChallenge('cancel-sync'));
      const auth = client.authenticate();
      await vi.waitFor(() =>
        expect(framesWithTag(socket, Tag.AUTH)).toHaveLength(1),
      );
      socket.receive(encodeAuthOk([]));
      await auth;
      vi.spyOn(store, 'computeDriveSyncState').mockResolvedValue({
        drive: 'did:ad:drive',
        driveHash: 'hash',
        peers: [],
        resources: {},
      } as never);
      const internal = client as unknown as {
        sendFullSyncState: (drive: string) => void;
        startVVSync: (drive: string) => Promise<void>;
      };
      await internal.startVVSync('did:ad:drive');
      if (reason === 'disconnect') client.close();
      else store.setAgent(undefined);
      internal.sendFullSyncState('did:ad:drive');
      expect(framesWithTag(socket, Tag.SYNC)).toHaveLength(1);
      client.close();
    },
  );

  it('caches a received drive schema and uploads none', async ({ expect }) => {
    const { client, socket, store } = await connectedClient();
    const frame = Uint8Array.of(Tag.DRIVE_SCHEMA, 1, 2);
    const db = {
      driveSchemaFrames: vi.fn(async () => [frame]),
      cacheDriveSchema: vi.fn(async () => {}),
    };
    vi.spyOn(store, 'getClientDb').mockReturnValue(
      db as unknown as ClientDbWorker,
    );
    vi.spyOn(store, 'computeDriveSyncState').mockResolvedValue({
      drive: 'atomic:drive',
      driveHash: 'abc123',
      peers: [],
      resources: {},
    } as Awaited<ReturnType<typeof store.computeDriveSyncState>>);
    socket.receive(encodeAuthOk(['drive-schema', 'canonical-scheme']));
    await client.resyncDrive('atomic:drive');
    expect(framesWithTag(socket, Tag.DRIVE_SCHEMA)).toEqual([]);
    expect(db.driveSchemaFrames).not.toHaveBeenCalled();
    socket.receive(frame);
    expect(db.cacheDriveSchema).toHaveBeenCalledWith(frame.subarray(1));
    client.close();
  });

  it.for([true, false])(
    'hands a key log to the local database only when told to: %s',
    async (acceptAgentLogs, { expect }) => {
      const { client, socket, store } = await connectedClient();
      const db = { receiveAgentLog: vi.fn(async () => {}) };
      vi.spyOn(store, 'getClientDb').mockReturnValue(
        db as unknown as ClientDbWorker,
      );
      const frame = Uint8Array.of(Tag.AGENT_LOG, 0, 0, 1);
      Object.assign(store, { acceptAgentLogs });
      socket.receive(frame);
      expect(db.receiveAgentLog.mock.calls).toEqual(
        acceptAgentLogs ? [[frame.subarray(1)]] : [],
      );
      client.close();
    },
  );

  it('probes with a binary SYNC and sends the full state on SYNC_RESEND', async ({
    expect,
  }) => {
    const { client, socket, store } = await connectedClient();
    vi.spyOn(store, 'computeDriveSyncState').mockResolvedValue({
      drive: 'did:ad:drive',
      driveHash: 'abc123',
      peers: [],
      resources: {},
    } as unknown as Awaited<ReturnType<typeof store.computeDriveSyncState>>);
    const full = vi
      .spyOn(
        client as unknown as {
          sendFullSyncState: (sync: DriveSyncSession) => void;
        },
        'sendFullSyncState',
      )
      .mockReturnValue(undefined);

    await (
      client as unknown as { startVVSync: (d: string) => Promise<void> }
    ).startVVSync('did:ad:drive');

    expect(store.getSyncStatus().syncingDrives).toEqual(['atomic:drive']);
    const syncs = framesWithTag(socket, Tag.SYNC);
    expect(syncs).toHaveLength(1);
    const frame = syncs[0];
    const dl = (frame[1] << 8) | frame[2];
    expect(new TextDecoder().decode(frame.subarray(3, 3 + dl))).toBe(
      'did:ad:drive',
    );
    const ho = 3 + dl;
    const hl = (frame[ho] << 8) | frame[ho + 1];
    expect(new TextDecoder().decode(frame.subarray(ho + 2, ho + 2 + hl))).toBe(
      'abc123',
    );
    expect(
      JSON.parse(new TextDecoder().decode(frame.subarray(ho + 2 + hl))),
    ).toEqual({ peers: [], resources: {}, probe: true });

    socket.receive(encodeSyncResend('did:ad:drive'));
    expect(full).toHaveBeenCalledWith(store.activeDriveSync('atomic:drive'));
    client.close();
  });
});

describe('WSClient legacy scheme sync', () => {
  const original = globalThis.WebSocket;
  afterEach(() => {
    globalThis.WebSocket = original;
    vi.restoreAllMocks();
  });

  it('uses legacy nested subjects in the full sync', async () => {
    const { client, socket, store } = await connectedClient();
    const internal = client as unknown as {
      sendFullSyncState: (sync: DriveSyncSession) => void;
    };
    const sync = store.startDriveSync('atomic:drive');
    sync.probe = {
      drive: 'atomic:drive',
      driveHash: 'hash',
      peers: ['1'],
      resources: { 'atomic:doc': [1] },
    };
    internal.sendFullSyncState(sync);
    const frame = framesWithTag(socket, Tag.SYNC).at(-1)!;
    const dl = (frame[1] << 8) | frame[2];
    const ho = 3 + dl;
    const hl = (frame[ho] << 8) | frame[ho + 1];
    const body = JSON.parse(
      new TextDecoder().decode(frame.subarray(ho + 2 + hl)),
    );
    assert(body).toEqual({ peers: ['1'], resources: { 'did:ad:doc': [1] } });
    client.close();
  });

  it('exports canonical in-memory snapshots when a legacy peer requests them', async () => {
    const { client, socket, store } = await connectedClient();
    const resource = store.getResourceLoading('atomic:doc');
    await resource.set(
      'https://atomicdata.dev/properties/name',
      'offline edit',
    );
    const sync = store.startDriveSync('atomic:drive');
    await (
      client as unknown as {
        handleSyncDiff: (
          diff: unknown,
          sync: DriveSyncSession,
        ) => Promise<void>;
      }
    ).handleSyncDiff(
      {
        drive: 'did:ad:drive',
        pull: ['did:ad:doc'],
        push: [],
      },
      sync,
    );
    assert(framesWithTag(socket, Tag.SYNC_PUSH)).toHaveLength(1);
    client.close();
  });
});

describe('WSClient live collaboration', () => {
  const original = globalThis.WebSocket;

  afterEach(() => {
    globalThis.WebSocket = original;
    vi.restoreAllMocks();
  });

  it('sends and receives cursors, edits and presence as EPHEMERAL frames', async ({
    expect,
  }) => {
    const { client, socket, store } = await connectedClient();

    socket.receive(encodeChallenge('collaboration'));
    const auth = client.authenticate();
    await vi.waitFor(() =>
      expect(framesWithTag(socket, Tag.AUTH)).toHaveLength(1),
    );
    socket.receive(encodeAuthOk([]));
    await auth;

    // Outbound: one binary frame per channel, agent left for the server.
    client.sendLoroEphemeralUpdate('did:ad:doc', new Uint8Array([1]));
    client.sendLoroSyncUpdate('did:ad:doc', new Uint8Array([2]));
    client.sendPresenceUpdate('did:ad:drive', new Uint8Array([3]));
    const sent = framesWithTag(socket, Tag.EPHEMERAL).map(f =>
      decodeEphemeral(f.subarray(1)),
    );
    expect(sent.map(f => [f?.kind, f?.subject, f?.agent])).toEqual([
      [EphemeralKind.LORO, 'did:ad:doc', ''],
      [EphemeralKind.DOC, 'did:ad:doc', ''],
      [EphemeralKind.PRESENCE, 'did:ad:drive', ''],
    ]);

    // Inbound: each kind reaches its own subscriber map on the store.
    const cursors: number[][] = [];
    const edits: number[][] = [];
    const presence: number[][] = [];
    store.subscribeLoroEphemeral('did:ad:doc', u => cursors.push([...u]));
    store.subscribeLoroSync('did:ad:doc', u => edits.push([...u]));
    store.subscribePresenceUpdates('did:ad:drive', u => presence.push([...u]));
    socket.receive(
      encodeEphemeral(
        EphemeralKind.LORO,
        'did:ad:doc',
        'did:ad:agent:bob',
        new Uint8Array([4]),
      ),
    );
    socket.receive(
      encodeEphemeral(EphemeralKind.DOC, 'did:ad:doc', '', new Uint8Array([5])),
    );
    socket.receive(
      encodeEphemeral(
        EphemeralKind.PRESENCE,
        'did:ad:drive',
        '',
        new Uint8Array([6]),
      ),
    );
    expect(cursors).toEqual([[4]]);
    expect(edits).toEqual([[5]]);
    expect(presence).toEqual([[6]]);
    client.close();
  });
});

describe('WSClient drive subscription', () => {
  const original = globalThis.WebSocket;

  afterEach(() => {
    globalThis.WebSocket = original;
    vi.restoreAllMocks();
  });

  it('subscribes mounted agent profiles, restores them on reconnect, and releases the last reader', async ({
    expect,
  }) => {
    const { client, socket, store } = await connectedClient();
    socket.receive(encodeChallenge('profile-subscription'));
    const auth = client.authenticate();
    await vi.waitFor(() =>
      expect(framesWithTag(socket, Tag.AUTH)).toHaveLength(1),
    );
    socket.receive(encodeAuthOk([]));
    await auth;
    vi.spyOn(store, 'getWebSocketForSubject').mockReturnValue(client);
    store.setServerConnected(true);
    const subject = 'did:ad:agent:other-user';
    const changed = vi.fn();
    const stopFirst = store.subscribe(subject, changed);
    const stopSecond = store.subscribe(subject, vi.fn());
    const subjects = (tag: number) =>
      framesWithTag(socket, tag).map(frame =>
        new TextDecoder().decode(frame.subarray(1)),
      );
    expect(subjects(Tag.SUB)).toEqual([subject]);
    stopFirst();
    expect(subjects(Tag.UNSUB)).toEqual([]);
    // Connection-open/auth replay restores mounted profiles as well as drives.
    (client as unknown as { reSubscribeAll(): void }).reSubscribeAll();
    expect(subjects(Tag.SUB)).toEqual([subject, subject]);
    stopSecond();
    expect(subjects(Tag.UNSUB)).toEqual([subject]);
    (client as unknown as { reSubscribeAll(): void }).reSubscribeAll();
    expect(subjects(Tag.SUB)).toHaveLength(2);
    // Legacy callers release through Store.unsubscribe rather than the disposer.
    store.subscribe(subject, changed);
    store.unsubscribe(subject, changed);
    expect(subjects(Tag.UNSUB)).toEqual([subject, subject]);
    // Ordinary resources continue using drive-wide fan-out.
    const stopDocument = store.subscribe('did:ad:document', vi.fn());
    expect(subjects(Tag.SUB)).toEqual([subject, subject, subject]);
    stopDocument();
    expect(subjects(Tag.UNSUB)).toEqual([subject, subject]);
    client.close();
  });

  it('reconciles drives selected after authentication without reopening the socket', async ({
    expect,
  }) => {
    const { client, socket, store } = await connectedClient();
    socket.receive(encodeChallenge('late-drive'));
    const auth = client.authenticate();
    await vi.waitFor(() =>
      expect(framesWithTag(socket, Tag.AUTH)).toHaveLength(1),
    );
    socket.receive(encodeAuthOk([]));
    await auth;
    await new Promise(resolve => setTimeout(resolve, 10));
    vi.mocked(store.getDrive).mockRestore();
    vi.spyOn(store, 'isLiveSyncedDrive').mockImplementation(
      drive => drive !== 'did:ad:local',
    );
    vi.spyOn(store, 'computeDriveSyncState').mockResolvedValue({
      drive: 'did:ad:a',
      driveHash: 'hash',
      resources: {},
      peers: [],
    });

    for (const drive of ['did:ad:a', 'did:ad:b']) {
      const before = framesWithTag(socket, Tag.SYNC).length;
      store.setDrive(drive);
      await vi.waitFor(() =>
        expect(framesWithTag(socket, Tag.SYNC)).toHaveLength(before + 1),
      );
    }

    const before = framesWithTag(socket, Tag.SYNC).length;
    store.setDrive('did:ad:local');
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(framesWithTag(socket, Tag.SYNC)).toHaveLength(before);
    client.close();
  });

  it('reconciles the selected drive after reauthentication on an open socket', async ({
    expect,
  }) => {
    const { client, socket, store } = await connectedClient();
    socket.receive(encodeChallenge('signin-drive'));
    const initial = client.authenticate();
    await vi.waitFor(() =>
      expect(framesWithTag(socket, Tag.AUTH)).toHaveLength(1),
    );
    socket.receive(encodeAuthOk([]));
    await initial;
    await new Promise(resolve => setTimeout(resolve, 10));
    socket.sent.length = 0;
    vi.mocked(store.getDrive).mockReturnValue('did:ad:a');
    vi.spyOn(store, 'isLiveSyncedDrive').mockReturnValue(true);
    vi.spyOn(store, 'computeDriveSyncState').mockResolvedValue({
      drive: 'did:ad:a',
      driveHash: 'hash',
      resources: {},
      peers: [],
    });
    const auth = client.authenticate(true);
    await vi.waitFor(() =>
      expect(framesWithTag(socket, Tag.AUTH)).toHaveLength(1),
    );
    socket.receive(encodeAuthOk([]));
    await auth;
    await vi.waitFor(() =>
      expect(framesWithTag(socket, Tag.SYNC).length).toBeGreaterThan(0),
    );
    client.close();
  });

  it('waits for a new drive genesis acknowledgement before subscribing', async ({
    expect,
  }) => {
    const { client, socket, store } = await connectedClient();
    socket.receive(encodeChallenge('new-drive'));
    const auth = client.authenticate();
    await vi.waitFor(() =>
      expect(framesWithTag(socket, Tag.AUTH)).toHaveLength(1),
    );
    socket.receive(encodeAuthOk([]));
    await auth;
    await new Promise(resolve => setTimeout(resolve, 10));
    socket.sent.length = 0;
    const drive = new Resource('did:ad:new-drive');
    store.resources.set(drive.subject, drive);
    store.outbox.setGenesisCommit(drive.subject, signedCommit());
    // Locally stamped metadata does not prove the server has the genesis.
    drive.setLastCommitValue('did:ad:commit:local');
    vi.mocked(store.getDrive).mockReturnValue(drive.subject);
    vi.spyOn(store, 'computeDriveSyncState').mockResolvedValue({
      drive: drive.subject,
      driveHash: 'hash',
      resources: {},
      peers: [],
    });
    store.setDrive(drive.subject);
    await Promise.resolve();
    expect(framesWithTag(socket, Tag.SUB)).toHaveLength(0);
    expect(framesWithTag(socket, Tag.SYNC)).toHaveLength(0);
    store.outbox.clearGenesis(drive.subject);
    drive.setLastCommitValue('did:ad:commit:ack');
    await store.notifyResourceSaved(drive);
    await vi.waitFor(() =>
      expect(framesWithTag(socket, Tag.SYNC)).toHaveLength(1),
    );
    expect(framesWithTag(socket, Tag.SUB)).toHaveLength(1);
    client.close();
  });

  describe('a held subscription on a resource the reader cannot read yet', () => {
    const PRIVATE = 'did:ad:private-home';

    async function liveClient() {
      const { client, socket, store } = await connectedClient();
      vi.spyOn(store, 'getAgent').mockReturnValue(undefined);
      vi.spyOn(store, 'getWebSocketForSubject').mockReturnValue(client);
      const resource = new Resource(PRIVATE);
      store.resources.set(store.normalizeSubject(PRIVATE), resource);

      return { client, socket, store, resource };
    }

    it.each([ErrorType.NotFound, ErrorType.Unauthorized])(
      'sends no SUB while the resource is known to be %s',
      async errorType => {
        const { client, socket, store, resource } = await liveClient();
        resource.setError(new AtomicError('Not readable', errorType));
        store.subscribeLive(PRIVATE);
        assert(framesWithTag(socket, Tag.SUB)).toHaveLength(0);
        client.close();
      },
    );

    it('sends no SUB for an unsaved resource or one awaiting its genesis', async () => {
      const { client, socket, store, resource } = await liveClient();
      resource.new = true;
      store.outbox.setGenesisCommit(PRIVATE, signedCommit());
      store.subscribeLive(PRIVATE);
      assert(framesWithTag(socket, Tag.SUB)).toHaveLength(0);
      client.close();
    });

    it('sends no SUB for a resource that is not in the store yet, and sends it once it loads', async () => {
      const { client, socket, store } = await liveClient();
      store.resources.delete(store.normalizeSubject(PRIVATE));
      store.subscribeLive(PRIVATE);
      assert(framesWithTag(socket, Tag.SUB)).toHaveLength(0);
      const loaded = new Resource(PRIVATE);
      loaded.new = false;
      store.resources.set(store.normalizeSubject(PRIVATE), loaded);
      store.notifyResourceUpdated(loaded);
      assert(framesWithTag(socket, Tag.SUB)).toHaveLength(1);
      // Further updates do not repeat it.
      store.notifyResourceUpdated(loaded);
      assert(framesWithTag(socket, Tag.SUB)).toHaveLength(1);
      client.close();
    });

    it('sends the SUB once an errored resource loads without error', async () => {
      const { client, socket, store, resource } = await liveClient();
      resource.setError(new AtomicError('Not found', ErrorType.NotFound));
      store.subscribeLive(PRIVATE);
      assert(framesWithTag(socket, Tag.SUB)).toHaveLength(0);
      resource.setError(undefined as never);
      resource.new = false;
      store.notifyResourceUpdated(resource);
      assert(framesWithTag(socket, Tag.SUB)).toHaveLength(1);
      client.close();
    });
  });

  describe('a subject owned by both a live subscription and the drive SUB', () => {
    const PRIVATE = 'did:ad:private-home';
    const TEAM = 'did:ad:team-drive';

    async function setup() {
      const { client, socket, store } = await connectedClient();
      vi.spyOn(store, 'getAgent').mockReturnValue(undefined);
      vi.spyOn(store, 'getWebSocketForSubject').mockReturnValue(client);
      vi.spyOn(store, 'isLiveSyncedDrive').mockReturnValue(true);

      for (const subject of [PRIVATE, TEAM]) {
        const resource = new Resource(subject);
        resource.new = false;
        store.resources.set(store.normalizeSubject(subject), resource);
      }

      const subjects = (tag: number) =>
        framesWithTag(socket, tag).map(frame =>
          new TextDecoder().decode(frame.subarray(1)),
        );
      const internal = client as unknown as {
        subscribeToDrive(): void;
        reSubscribeAll(): void;
      };

      return { client, socket, store, subjects, internal };
    }

    it('holds a new drive subscription through signing and the connection handshake', async ({
      expect,
    }) => {
      const { client, store, subjects, internal } = await setup();
      vi.mocked(store.getDrive).mockReturnValue(PRIVATE);
      const drive = store.resources.get(store.normalizeSubject(PRIVATE))!;
      drive.new = true;
      internal.subscribeToDrive();
      expect(subjects(Tag.SUB)).toEqual([]);

      // Signing clears new before save moves the genesis into the outbox.
      drive.new = false;
      drive.stashGenesis(signedCommit());
      internal.reSubscribeAll();
      expect(subjects(Tag.SUB)).toEqual([]);

      // As on a reload, the stored copy no longer has a stashed genesis.
      const saved = new Resource(PRIVATE);
      saved.new = false;
      store.resources.set(store.normalizeSubject(PRIVATE), saved);
      await store.notifyResourceSaved(saved);
      expect(subjects(Tag.SUB)).toEqual([PRIVATE]);
      client.close();
    });

    it('sends the held SUB after ResourceSaved once the genesis is cleared', async () => {
      const { client, socket, store } = await setup();
      const resource = store.resources.get(store.normalizeSubject(PRIVATE))!;
      resource.new = true;
      store.outbox.setGenesisCommit(PRIVATE, signedCommit());
      store.subscribeLive(PRIVATE);
      assert(framesWithTag(socket, Tag.SUB)).toHaveLength(0);
      store.outbox.clearGenesis(PRIVATE);
      resource.new = false;
      // No ResourceUpdated fires, only ResourceSaved.
      await store.notifyResourceSaved(resource);
      assert(framesWithTag(socket, Tag.SUB)).toHaveLength(1);
      client.close();
    });

    it('does not UNSUB the private drive when the hook releases after the drive switch', async ({
      expect,
    }) => {
      const { client, store, subjects, internal } = await setup();
      vi.mocked(store.getDrive).mockReturnValue(TEAM);
      internal.subscribeToDrive();
      const release = store.subscribeLive(PRIVATE);
      expect(subjects(Tag.SUB)).toEqual([TEAM, PRIVATE]);
      // DriveChanged handler runs first, then the hook cleanup.
      vi.mocked(store.getDrive).mockReturnValue(PRIVATE);
      internal.subscribeToDrive();
      // Team drive is released; the private one is held by the live SUB.
      expect(subjects(Tag.UNSUB)).toEqual([TEAM]);
      release();
      expect(subjects(Tag.UNSUB)).toEqual([TEAM]);
      client.close();
    });

    it('UNSUBs the old drive on a switch only when no live subscription holds it', async ({
      expect,
    }) => {
      const { client, store, subjects, internal } = await setup();
      vi.mocked(store.getDrive).mockReturnValue(PRIVATE);
      internal.subscribeToDrive();
      const release = store.subscribeLive(PRIVATE);
      vi.mocked(store.getDrive).mockReturnValue(TEAM);
      internal.subscribeToDrive();
      expect(subjects(Tag.UNSUB)).toEqual([]);
      // The live SUB still works for reconnects and is not sent twice.
      const before = subjects(Tag.SUB).length;
      release();
      expect(subjects(Tag.UNSUB)).toEqual([PRIVATE]);
      expect(subjects(Tag.SUB)).toHaveLength(before);
      // Without a live holder the switch away UNSUBs.
      vi.mocked(store.getDrive).mockReturnValue(PRIVATE);
      internal.subscribeToDrive();
      vi.mocked(store.getDrive).mockReturnValue(TEAM);
      internal.subscribeToDrive();
      expect(subjects(Tag.UNSUB)).toEqual([PRIVATE, TEAM, PRIVATE]);
      client.close();
    });

    it('resends a held SUB once and a sent one once after a reconnect', async ({
      expect,
    }) => {
      const { client, store, subjects, internal } = await setup();
      store.subscribeLive(PRIVATE);
      const held = store.resources.get(store.normalizeSubject(TEAM))!;
      held.new = true;
      store.subscribeLive(TEAM);
      expect(subjects(Tag.SUB)).toEqual([PRIVATE]);
      internal.reSubscribeAll();
      expect(subjects(Tag.SUB)).toEqual([PRIVATE, PRIVATE]);
      held.new = false;
      store.notifyResourceUpdated(held);
      expect(subjects(Tag.SUB)).toEqual([PRIVATE, PRIVATE, TEAM]);
      store.notifyResourceUpdated(held);
      expect(subjects(Tag.SUB)).toHaveLength(3);
      internal.reSubscribeAll();
      expect(subjects(Tag.SUB).sort()).toEqual(
        [PRIVATE, PRIVATE, TEAM, PRIVATE, TEAM].sort(),
      );
      client.close();
    });
  });

  describe('a drive whose root did not load', () => {
    const FOLDER = 'atomic:shared-folder';

    async function open(errorType: ErrorType) {
      const { client, socket, store } = await connectedClient();
      const resource = new Resource('atomic:private-drive');
      resource.setError(new AtomicError('Not readable', errorType));
      store.resources.set('atomic:private-drive', resource);
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(store, 'getAgent').mockReturnValue(undefined);
      vi.spyOn(store, 'getDrive').mockReturnValue('did:ad:private-drive');
      vi.spyOn(store, 'isLiveSyncedDrive').mockReturnValue(true);
      vi.spyOn(store, 'computeDriveSyncState').mockResolvedValue({
        drive: 'did:ad:private-drive',
        driveHash: 'hash',
        peers: [],
        resources: {},
        vvs: { [FOLDER]: { '1': 1 } },
      });
      const internal = client as unknown as {
        subscribeToDrive(): void;
        startVVSync(drive: string): Promise<void>;
      };
      internal.subscribeToDrive();
      await internal.startVVSync('did:ad:private-drive');

      return { client, socket, store };
    }

    const refusal = (message: string) =>
      encodeError(0, ErrorCode.UNAUTHORIZED_READ, message);

    it('is not subscribed or synced when it does not exist', async () => {
      const { client, socket } = await open(ErrorType.NotFound);
      assert(framesWithTag(socket, Tag.SUB)).toHaveLength(0);
      assert(framesWithTag(socket, Tag.SYNC)).toHaveLength(0);
      client.close();
    });

    it('is subscribed and synced when only the root is closed (#2995)', async () => {
      const { client, socket, store } = await open(ErrorType.Unauthorized);
      assert(framesWithTag(socket, Tag.SUB)).toHaveLength(1);
      assert(framesWithTag(socket, Tag.SYNC)).toHaveLength(1);

      const bytes = new TextEncoder().encode('did:ad:private-drive');
      socket.receive(new Uint8Array([Tag.SYNC_OK, 0, bytes.length, ...bytes]));
      const status = store.getSyncStatus();
      assert(status.syncInProgress).toBe(false);
      assert(status.lastDriveSync?.drive).toBe('did:ad:private-drive');
      // The server does not say what was deleted meanwhile, so lists keep
      // asking it instead of trusting the local index.
      assert(store.hasCompletedDriveSyncFor('did:ad:private-drive')).toBe(
        false,
      );
      client.close();
    });

    it('is left alone when nothing in it is readable', async () => {
      const { client, socket, store } = await open(ErrorType.Unauthorized);
      socket.receive(
        refusal('SYNC refused for did:ad:private-drive: not readable'),
      );
      assert(store.getSyncStatus().syncInProgress).toBe(false);
      assert(store.getSyncStatus().lastDriveSyncError).toBeUndefined();
      client.close();
    });

    it('is subscribed again, once, when the root is taken away', async () => {
      const { client, socket } = await open(ErrorType.Unauthorized);
      const refuse = (reason: string) =>
        socket.receive(
          refusal(`SUB refused for did:ad:private-drive: ${reason}`),
        );
      refuse('read access was removed');
      assert(framesWithTag(socket, Tag.SUB)).toHaveLength(2);
      refuse('not readable');
      assert(framesWithTag(socket, Tag.SUB)).toHaveLength(2);
      client.close();
    });
  });

  it('UNSUBs the previous drive when the store switches drives', async ({
    expect,
  }) => {
    const { client, socket, store } = await connectedClient();
    socket.receive(encodeChallenge('drive-subscription'));
    const auth = client.authenticate();
    await vi.waitFor(() =>
      expect(framesWithTag(socket, Tag.AUTH)).toHaveLength(1),
    );
    socket.receive(encodeAuthOk([]));
    await auth;
    vi.spyOn(store, 'isLiveSyncedDrive').mockReturnValue(true);
    const subscribe = (
      client as unknown as { subscribeToDrive: () => void }
    ).subscribeToDrive.bind(client);

    vi.spyOn(store, 'getDrive').mockReturnValue('did:ad:drive-a');
    subscribe();
    expect(framesWithTag(socket, Tag.SUB)).toHaveLength(1);
    expect(framesWithTag(socket, Tag.UNSUB)).toHaveLength(0);

    // Same drive again: idempotent, nothing is unsubscribed.
    subscribe();
    expect(framesWithTag(socket, Tag.UNSUB)).toHaveLength(0);

    vi.spyOn(store, 'getDrive').mockReturnValue('did:ad:drive-b');
    subscribe();
    const unsubs = framesWithTag(socket, Tag.UNSUB);
    expect(unsubs).toHaveLength(1);
    expect(new TextDecoder().decode(unsubs[0].subarray(1))).toBe(
      'did:ad:drive-a',
    );
    expect(framesWithTag(socket, Tag.SUB)).toHaveLength(3);
    const missingDrive = new Resource('did:ad:missing-drive');
    missingDrive.setError(new AtomicError('Not here', ErrorType.NotFound));
    store.resources.set(missingDrive.subject, missingDrive);
    vi.spyOn(store, 'getDrive').mockReturnValue('did:ad:missing-drive');
    subscribe();
    expect(framesWithTag(socket, Tag.SUB)).toHaveLength(3);
    client.close();
  });
});

describe('WSClient.postCommit', () => {
  const original = globalThis.WebSocket;

  afterEach(() => {
    globalThis.WebSocket = original;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  async function postingClient() {
    const ctx = await connectedClient();
    // Authentication has its own tests above; here it is a no-op.
    vi.spyOn(ctx.client, 'authenticate').mockResolvedValue(undefined);

    return ctx;
  }

  const sentRequestIds = (socket: FakeWebSocket) =>
    framesWithTag(socket, Tag.COMMIT).map(
      f => decodeCommit(f.subarray(1))!.requestId,
    );

  it('clears the timeout when sending throws', async ({ expect }) => {
    const { client, socket } = await postingClient();
    vi.useFakeTimers();
    const failed = new Error('socket send failed');
    vi.spyOn(socket, 'send').mockImplementationOnce(() => {
      throw failed;
    });
    await expect(client.postCommit(signedCommit())).rejects.toBe(failed);
    expect(vi.getTimerCount()).toBe(0);
    client.close();
  });

  it('resolves a slim COMMIT_OK with the local commit carrying the server id', async ({
    expect,
  }) => {
    const { client, socket } = await postingClient();
    const commit = signedCommit();

    const pending = client.postCommit(commit);
    await vi.waitFor(() => expect(sentRequestIds(socket)).toHaveLength(1));
    const [rid] = sentRequestIds(socket);
    const wire = decodeCommit(framesWithTag(socket, Tag.COMMIT)[0].subarray(1));
    expect(wire?.commitJson).toBe(
      serializeDeterministically({ ...commit }, true),
    );

    socket.receive(encodeCommitOkSlim(rid, 'did:ad:commit:sig-abc'));
    const created = await pending;
    expect(created.id).toBe('did:ad:commit:sig-abc');
    expect(created.signature).toBe('sig-abc');
    expect(created.subject).toBe('did:ad:doc');
    client.close();
  });

  it('lists commit-pace in its HELLO', async ({ expect }) => {
    const { client, socket } = await postingClient();
    const hello = framesWithTag(socket, Tag.HELLO)[0];
    expect(decodeHelloCaps(hello.subarray(1))).toContain('commit-pace');
    client.close();
  });

  it('hands the pace_ms of a paced COMMIT_OK to the store', async ({
    expect,
  }) => {
    const { client, socket, store } = await postingClient();
    const report = vi.spyOn(store, 'reportServerPace');

    const pending = client.postCommit(signedCommit());
    await vi.waitFor(() => expect(sentRequestIds(socket)).toHaveLength(1));
    const [rid] = sentRequestIds(socket);
    socket.receive(encodeCommitOkPaced(rid, 'did:ad:commit:sig-abc', 2500));

    const created = await pending;
    expect(created.id).toBe('did:ad:commit:sig-abc');
    expect(report).toHaveBeenCalledWith(2500);
    client.close();
  });

  it('does not report pace for an unpaced COMMIT_OK', async ({ expect }) => {
    const { client, socket, store } = await postingClient();
    const report = vi.spyOn(store, 'reportServerPace');

    const pending = client.postCommit(signedCommit());
    await vi.waitFor(() => expect(sentRequestIds(socket)).toHaveLength(1));
    socket.receive(
      encodeCommitOkSlim(sentRequestIds(socket)[0], 'did:ad:commit:sig-abc'),
    );
    await pending;
    expect(report).not.toHaveBeenCalled();
    client.close();
  });

  it('logs a DEPRECATED_CLIENT notice and fails nothing', async ({
    expect,
  }) => {
    const { client, socket } = await postingClient();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const toast = vi.spyOn(client['store'], 'notifyError');

    const pending = client.postCommit(signedCommit());
    await vi.waitFor(() => expect(sentRequestIds(socket)).toHaveLength(1));

    socket.receive(
      encodeError(
        0,
        ErrorCode.DEPRECATED_CLIENT,
        'This client predates AtomicServer v0.41.0-beta.8',
      ),
    );

    expect(warn).toHaveBeenCalledTimes(1);
    expect(toast).not.toHaveBeenCalled();

    // The request that was in flight is still answered normally.
    socket.receive(
      encodeCommitOkSlim(sentRequestIds(socket)[0], 'did:ad:commit:sig-abc'),
    );
    await pending;
    warn.mockRestore();
    client.close();
  });

  it('rejects a BUSY refusal with its retry delay', async ({ expect }) => {
    const { client, socket } = await postingClient();

    const pending = client.postCommit(signedCommit());
    await vi.waitFor(() => expect(sentRequestIds(socket)).toHaveLength(1));
    socket.receive(
      encodeError(
        sentRequestIds(socket)[0],
        ErrorCode.BUSY,
        'Server busy; retry_after_ms=1730',
      ),
    );

    const error = await pending.catch(e => e);
    expect(error).toBeInstanceOf(AtomicError);
    expect(error.code).toBe(ErrorCode.BUSY);
    expect(error.retryAfterMs).toBe(1730);
    client.close();
  });

  it('reads the retry delay of a legacy rate-limit refusal', async ({
    expect,
  }) => {
    const { client, socket } = await postingClient();

    const pending = client.postCommit(signedCommit());
    await vi.waitFor(() => expect(sentRequestIds(socket)).toHaveLength(1));
    socket.receive(
      encodeError(
        sentRequestIds(socket)[0],
        ErrorCode.UNKNOWN,
        'Too many writes; retry after 3 seconds',
      ),
    );

    const error = await pending.catch(e => e);
    expect(error.retryAfterMs).toBe(3000);
    client.close();
  });

  it('still accepts the legacy full-JSON COMMIT_OK', async ({ expect }) => {
    const { client, socket } = await postingClient();

    const pending = client.postCommit(signedCommit());
    await vi.waitFor(() => expect(sentRequestIds(socket)).toHaveLength(1));
    const [rid] = sentRequestIds(socket);

    socket.receive(
      encodeCommitOk(
        rid,
        JSON.stringify({
          '@id': 'https://example.com/commits/sig-abc',
          'https://atomicdata.dev/properties/subject': 'did:ad:doc',
          'https://atomicdata.dev/properties/signer': 'did:ad:agent:alice',
          'https://atomicdata.dev/properties/createdAt': 1,
          'https://atomicdata.dev/properties/signature': 'sig-abc',
        }),
      ),
    );
    const created = await pending;
    expect(created.id).toBe('https://example.com/commits/sig-abc');
    expect(created.signature).toBe('sig-abc');
    client.close();
  });

  it('an ERROR settles only the commit whose request id it names', async ({
    expect,
  }) => {
    const { client, socket } = await postingClient();

    const first = client.postCommit(signedCommit());
    const second = client.postCommit({
      ...signedCommit(),
      signature: 'sig-def',
    } as Commit);
    await vi.waitFor(() => expect(sentRequestIds(socket)).toHaveLength(2));
    const [ridA, ridB] = sentRequestIds(socket);
    expect(ridA).not.toBe(ridB);

    // Acks may come back in any order; the second commit is refused.
    socket.receive(
      encodeError(ridB, ErrorCode.UNAUTHORIZED_WRITE, 'no write right'),
    );
    await expect(second).rejects.toMatchObject({
      message: 'no write right',
      code: ErrorCode.UNAUTHORIZED_WRITE,
      // The server answered: the outbox may park it (`isDefiniteRefusal`).
      refusal: true,
    });

    socket.receive(encodeCommitOkSlim(ridA, 'did:ad:commit:sig-abc'));
    await expect(first).resolves.toMatchObject({
      id: 'did:ad:commit:sig-abc',
    });
    client.close();
  });

  it('a malformed COMMIT_OK rejects its pending commit instead of hanging', async ({
    expect,
  }) => {
    const { client, socket } = await postingClient();

    const pending = client.postCommit(signedCommit());
    await vi.waitFor(() => expect(sentRequestIds(socket)).toHaveLength(1));
    const [rid] = sentRequestIds(socket);

    // Legacy form without an `@id`.
    socket.receive(encodeCommitOk(rid, '{"a":1}'));
    await expect(pending).rejects.toThrow('Malformed COMMIT_OK');
    client.close();
  });
});

describe('WSClient SYNC_DIFF and the outbox', () => {
  const original = globalThis.WebSocket;

  afterEach(() => {
    globalThis.WebSocket = original;
    vi.restoreAllMocks();
  });

  it('does not push a subject the outbox still owns', async ({ expect }) => {
    const { client, socket, store } = await connectedClient();
    store.outbox.markDirty('did:ad:dirty');

    const exported: string[] = [];
    // Both subjects would have bytes to push; only the clean one may go.
    vi.spyOn(store.resources, 'get').mockImplementation(
      (subject: string) =>
        ({
          getLoroDoc: () => ({ subject }),
        }) as unknown as ReturnType<typeof store.resources.get>,
    );
    vi.spyOn(Resource, 'exportLoroBytesForSync').mockImplementation(
      (doc: unknown) => {
        exported.push((doc as { subject: string }).subject);

        return new Uint8Array([1]);
      },
    );

    const sync = store.startDriveSync('atomic:drive');
    await (
      client as unknown as {
        handleSyncDiff: (d: unknown, sync: DriveSyncSession) => Promise<void>;
      }
    ).handleSyncDiff(
      {
        drive: 'did:ad:drive',
        pull: ['did:ad:dirty', 'did:ad:clean'],
        push: [],
      },
      sync,
    );

    expect(exported).toEqual(['atomic:clean']);
    expect(framesWithTag(socket, Tag.SYNC_PUSH)).toHaveLength(1);
    client.close();
  });

  it("leaves out another agent's profile the server does not have", async ({
    expect,
  }) => {
    const { client, socket, store } = await connectedClient();
    const own = store.getAgent()!.subject!;
    const [lacking, behind, unsaid] = ['A', 'B', 'C'].map(
      letter => `atomic:agent:${letter.repeat(42)}A`,
    );
    const pull = [own, lacking, behind, unsaid, 'atomic:doc'];
    vi.spyOn(store.resources, 'get').mockReturnValue({
      getLoroDoc: () => ({}),
    } as unknown as Resource);
    vi.spyOn(Resource, 'exportLoroBytesForSync').mockReturnValue(
      new Uint8Array([1]),
    );

    await (
      client as unknown as {
        handleSyncDiff: (d: unknown, sync: DriveSyncSession) => Promise<void>;
      }
    ).handleSyncDiff(
      {
        drive: 'atomic:drive',
        pull,
        push: [],
        // An older server does not say what it has.
        pullFrom: {
          [own]: {},
          [lacking]: {},
          [behind]: { '1': 2 },
          'atomic:doc': {},
        },
      },
      store.startDriveSync('atomic:drive'),
    );

    const [frame] = framesWithTag(socket, Tag.SYNC_PUSH);
    const sent = decodeSyncPush(frame.subarray(1))!.entries;
    const same = (subject: string) => store.normalizeSubject(subject);
    expect(sent.map(e => same(e.subject))).toEqual(
      pull.filter(subject => subject !== lacking).map(same),
    );
    client.close();
  });
});

describe('WSClient.fetchMany', () => {
  const original = globalThis.WebSocket;

  afterEach(() => {
    globalThis.WebSocket = original;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  /** `[0x16] [request_id] [count] ([frame_len: u32] [frame])*` */
  const resultFrame = (requestId: number, frames: Uint8Array[]) => {
    const buf = new Uint8Array(
      5 + frames.reduce((sum, f) => sum + 4 + f.length, 0),
    );
    const view = new DataView(buf.buffer);
    buf[0] = Tag.GET_MANY_RESULT;
    view.setUint16(1, requestId);
    view.setUint16(3, frames.length);
    let off = 5;

    for (const frame of frames) {
      view.setUint32(off, frame.length);
      buf.set(frame, off + 4);
      off += 4 + frame.length;
    }

    return buf;
  };

  it('sends one GET_MANY and settles every entry in order', async ({
    expect,
  }) => {
    const { client, socket, store } = await connectedClient();
    vi.spyOn(client, 'authenticate').mockResolvedValue(undefined);
    socket.receive(encodeAuthOk(['get-many']));
    expect(client.supportsGetMany).toBe(true);

    await LoroLoader.initializeLoro();
    const { LoroDoc } = LoroLoader.Loro;
    const doc = new LoroDoc();
    doc
      .getMap('properties')
      .set('https://atomicdata.dev/properties/name', 'Batched');
    doc.commit();

    const results = client.fetchMany([
      'did:ad:found',
      'did:ad:missing',
      'did:ad:private',
    ]);
    await vi.waitFor(() =>
      expect(framesWithTag(socket, Tag.GET_MANY)).toHaveLength(1),
    );
    expect(framesWithTag(socket, Tag.GET)).toHaveLength(0);
    const requestId = requestIdOf(framesWithTag(socket, Tag.GET_MANY)[0]);
    socket.receive(
      resultFrame(requestId, [
        updateFrame(
          requestId,
          'did:ad:found',
          doc.export({ mode: 'snapshot' }),
        ),
        encodeError(
          requestId,
          ErrorCode.UNKNOWN,
          'Resource not found. did:ad:missing',
        ),
        encodeError(
          requestId,
          ErrorCode.UNKNOWN,
          'Unauthorized. did:ad:private',
        ),
      ]),
    );

    const [found, missing, unauthorized] = await results;
    expect(found).toBeInstanceOf(Resource);
    // Asked and answered in the legacy spelling; the store keys canonically.
    expect((found as Resource).subject).toBe('atomic:found');
    expect(
      (found as Resource).get('https://atomicdata.dev/properties/name'),
    ).toBe('Batched');
    expect(store.resources.get('atomic:found')).toBe(found);
    expect(missing).toMatchObject({ type: ErrorType.NotFound });
    expect(unauthorized).toMatchObject({ type: ErrorType.Unauthorized });
    client.close();
  });

  it('fetches an entry refused as RESULT_TOO_LARGE again with a single GET', async ({
    expect,
  }) => {
    const { client, socket, store } = await connectedClient();
    const apply = vi.spyOn(store, 'applyIncoming');
    vi.spyOn(client, 'authenticate').mockResolvedValue(undefined);
    socket.receive(encodeAuthOk(['get-many']));

    await LoroLoader.initializeLoro();
    const { LoroDoc } = LoroLoader.Loro;
    const doc = new LoroDoc();
    doc
      .getMap('properties')
      .set('https://atomicdata.dev/properties/name', 'Late');
    doc.commit();
    const snapshot = doc.export({ mode: 'snapshot' });

    const results = client.fetchMany(['did:ad:first', 'did:ad:second']);
    await vi.waitFor(() =>
      expect(framesWithTag(socket, Tag.GET_MANY)).toHaveLength(1),
    );
    const requestId = requestIdOf(framesWithTag(socket, Tag.GET_MANY)[0]);
    socket.receive(
      resultFrame(requestId, [
        updateFrame(requestId, 'did:ad:first', snapshot),
        encodeError(
          requestId,
          ErrorCode.RESULT_TOO_LARGE,
          'GET_MANY size limit reached',
        ),
      ]),
    );

    await vi.waitFor(() =>
      expect(framesWithTag(socket, Tag.GET)).toHaveLength(1),
    );
    const getId = requestIdOf(framesWithTag(socket, Tag.GET)[0]);
    socket.receive(updateFrame(getId, 'did:ad:second', snapshot));

    const [first, second] = await results;
    expect(first).toBeInstanceOf(Resource);
    expect(second).toBeInstanceOf(Resource);
    expect((second as Resource).subject).toBe('atomic:second');
    expect(apply.mock.calls.map(([change]) => change)).toMatchObject([
      { source: 'ws-pending-get', replaceLoroDocsFromRemote: true },
      { source: 'ws-pending-get', replaceLoroDocsFromRemote: true },
    ]);
    client.close();
  });

  it('does not retry entries from a batch that already timed out', async ({
    expect,
  }) => {
    const { client, socket } = await connectedClient();
    vi.spyOn(client, 'authenticate').mockResolvedValue(undefined);
    const fetch = vi.spyOn(client, 'fetch');
    socket.receive(encodeAuthOk(['get-many']));
    vi.useFakeTimers();
    const request = client.fetchMany(['did:ad:a']).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(10_000);
    const error = await request;
    expect(error).toBeInstanceOf(AtomicError);
    expect(error).toMatchObject({
      type: ErrorType.Transport,
      message: 'Timed out waiting for the resources to load.',
    });

    const id = requestIdOf(framesWithTag(socket, Tag.GET_MANY)[0]);
    socket.receive(
      resultFrame(id, [encodeError(id, ErrorCode.RESULT_TOO_LARGE, 'limit')]),
    );
    expect(fetch).not.toHaveBeenCalled();
    client.close();
  });

  it('rejects the whole batch on a top-level ERROR without refetching', async ({
    expect,
  }) => {
    const { client, socket } = await connectedClient();
    vi.spyOn(client, 'authenticate').mockResolvedValue(undefined);
    socket.receive(encodeAuthOk(['get-many']));

    const results = client.fetchMany(['did:ad:a', 'did:ad:b']);
    const settled = results.catch((e: unknown) => e);
    await vi.waitFor(() =>
      expect(framesWithTag(socket, Tag.GET_MANY)).toHaveLength(1),
    );
    const requestId = requestIdOf(framesWithTag(socket, Tag.GET_MANY)[0]);
    socket.receive(
      encodeError(requestId, ErrorCode.RESULT_TOO_LARGE, 'too many subjects'),
    );

    expect(await settled).toMatchObject({ code: ErrorCode.RESULT_TOO_LARGE });
    expect(framesWithTag(socket, Tag.GET)).toHaveLength(0);
    client.close();
  });

  it('falls back to single GETs when the server lacks the capability', async ({
    expect,
  }) => {
    const { client, socket } = await connectedClient();
    vi.spyOn(client, 'authenticate').mockResolvedValue(undefined);
    socket.receive(encodeAuthOk([]));
    expect(client.supportsGetMany).toBe(false);

    const results = client.fetchMany(['did:ad:a', 'did:ad:b']);
    await vi.waitFor(() =>
      expect(framesWithTag(socket, Tag.GET)).toHaveLength(2),
    );
    expect(framesWithTag(socket, Tag.GET_MANY)).toHaveLength(0);

    for (const frame of framesWithTag(socket, Tag.GET)) {
      socket.receive(
        encodeError(
          requestIdOf(frame),
          ErrorCode.UNKNOWN,
          'Resource not found. did:ad:x',
        ),
      );
    }

    const settled = await results;
    expect(settled).toHaveLength(2);
    expect(settled[0]).toMatchObject({ type: ErrorType.NotFound });
    client.close();
  });
});

describe('WSClient without enableLoro()', () => {
  const original = globalThis.WebSocket;

  afterEach(async () => {
    globalThis.WebSocket = original;
    vi.restoreAllMocks();
    await LoroLoader.initializeLoro();
  });

  it('answers the first GET instead of timing out', async ({ expect }) => {
    await LoroLoader.initializeLoro();
    const doc = new LoroLoader.Loro.LoroDoc();
    doc
      .getMap('properties')
      .set('https://atomicdata.dev/properties/name', 'First read');
    doc.commit();
    const snapshot = doc.export({ mode: 'snapshot' });

    // A fresh process that never called `enableLoro()`.
    const loader = LoroLoader as unknown as {
      _Loro: unknown;
      _initInFlight: unknown;
    };
    loader._Loro = undefined;
    loader._initInFlight = undefined;

    const { client, socket } = await connectedClient();
    // What `authenticate()` waits for before any request is sent.
    await (client as unknown as { openPromise: Promise<void> }).openPromise;
    vi.spyOn(client, 'authenticate').mockResolvedValue(undefined);

    const result = client.fetch('did:ad:first-read');
    await vi.waitFor(() =>
      expect(framesWithTag(socket, Tag.GET)).toHaveLength(1),
    );
    const frame = framesWithTag(socket, Tag.GET)[0];
    socket.receive(
      updateFrame(requestIdOf(frame), 'did:ad:first-read', snapshot),
    );

    const resource = await result;
    expect(resource.get('https://atomicdata.dev/properties/name')).toBe(
      'First read',
    );
    client.close();
  });

  it('fails a GET at once, saying what to fix, when loro-crdt cannot load', async ({
    expect,
  }) => {
    const loader = LoroLoader as unknown as {
      _Loro: unknown;
      _initInFlight: unknown;
    };
    loader._Loro = undefined;
    loader._initInFlight = undefined;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(LoroLoader, 'importModule').mockRejectedValue(
      new Error("Cannot find package 'loro-crdt'"),
    );

    const { client } = await connectedClient();
    const started = Date.now();

    await expect(client.fetch('did:ad:first-read')).rejects.toThrow(
      /could not load loro-crdt.*Cannot find package/,
    );
    expect(Date.now() - started).toBeLessThan(1000);
    client.close();
  });
});

/** Making a drive local downloads its missing attachments and waits for them
 *  (ATOMIC-BROWSER-6M). A `BLOB_RESPONSE` names no request, so the wait is
 *  matched by hash, and released only once the bytes are stored. */
describe('WSClient.fetchBlobs', () => {
  const original = globalThis.WebSocket;

  afterEach(() => {
    globalThis.WebSocket = original;
    vi.restoreAllMocks();
  });

  it('resolves once the requested blob is stored', async ({ expect }) => {
    const { client, socket, store } = await connectedClient();
    const stored: string[] = [];
    vi.spyOn(store, 'getClientDb').mockReturnValue({
      blake3Hash: async () => new Uint8Array(32).fill(3),
      putBlob: async (hash: Uint8Array) => {
        stored.push(Buffer.from(hash).toString('hex'));
      },
    } as unknown as ClientDbWorker);
    const hash = new Uint8Array(32).fill(3);

    const done = client.fetchBlobs([hash], 5_000);
    expect(framesWithTag(socket, Tag.BLOB_REQUEST)).toHaveLength(1);
    socket.receive(encodeBlobResponse(hash, new Uint8Array([1, 2])));
    await done;

    expect(stored).toEqual(['03'.repeat(32)]);
  });

  it('rejects mismatched attachment bytes without overwriting a good local copy', async ({
    expect,
  }) => {
    const { client, socket, store } = await connectedClient();
    const putBlob = vi.fn();
    vi.spyOn(store, 'getClientDb').mockReturnValue({
      putBlob,
      blake3Hash: async () => new Uint8Array(32),
    } as unknown as ClientDbWorker);
    const hash = new Uint8Array(32).fill(3);
    const done = client.fetchBlobs([hash], 5000);
    socket.receive(encodeBlobResponse(hash, new Uint8Array([1, 2])));
    await done;
    expect(putBlob).not.toHaveBeenCalled();
  });

  it('stores a slow file that arrives after the wait ended', async ({
    expect,
  }) => {
    const { client, socket, store } = await connectedClient();
    const hash = new Uint8Array(32).fill(3);
    const putBlob = vi.fn(async () => {});
    vi.spyOn(store, 'getClientDb').mockReturnValue({
      putBlob,
      blake3Hash: async () => hash,
    } as unknown as ClientDbWorker);
    await client.fetchBlobs([hash], 10);
    expect(putBlob).not.toHaveBeenCalled();
    socket.receive(encodeBlobResponse(hash, new Uint8Array([1, 2])));
    await vi.waitFor(() => expect(putBlob).toHaveBeenCalledOnce());
  });

  it('fetches the chunks of a File it receives, and looks once', async ({
    expect,
  }) => {
    const { client, socket, store } = await connectedClient();
    const parts = [1, 2].map(n => new Uint8Array([n]));
    const hashes = parts.map(part => blake3(part));
    const stored = new Map<string, Uint8Array>();
    const getBlob = vi.fn(
      async (hash: Uint8Array) => stored.get(bytesToHex(hash)) ?? null,
    );
    vi.spyOn(store, 'getClientDb').mockReturnValue({
      getBlob,
      blake3Hash: async (bytes: Uint8Array) => blake3(bytes),
      putBlob: async (hash: Uint8Array, bytes: Uint8Array) => {
        stored.set(bytesToHex(hash), bytes);
      },
    } as unknown as ClientDbWorker);
    const values: Record<string, unknown> = {
      'https://atomicdata.dev/properties/blob': `atomic:blob:${'0a'.repeat(32)}`,
      'https://atomicdata.dev/properties/chunks': hashes.map(
        hash => `atomic:blob:${bytesToHex(hash)}`,
      ),
    };
    const file = { get: (property: string) => values[property] };
    const check = () =>
      (
        client as unknown as {
          checkForMissingBlobs(file: unknown): Promise<void>;
        }
      ).checkForMissingBlobs(file);

    const done = check();
    await vi.waitFor(() =>
      expect(framesWithTag(socket, Tag.BLOB_REQUEST)).toHaveLength(2),
    );
    hashes.forEach((hash, i) =>
      socket.receive(encodeBlobResponse(hash, parts[i])),
    );
    await done;
    expect([...stored.keys()]).toEqual(hashes.map(bytesToHex));

    getBlob.mockClear();
    await check();
    expect(getBlob).not.toHaveBeenCalled();
  });

  it('gives up on a blob the server does not send', async ({ expect }) => {
    const { client, socket } = await connectedClient();

    await client.fetchBlobs([new Uint8Array(32).fill(4)], 10);

    expect(framesWithTag(socket, Tag.BLOB_REQUEST)).toHaveLength(1);
  });

  // ATOMIC-BROWSER-48: one missing attachment showed an error and failed every
  // read and write that was waiting on the same socket.
  it('keeps a missing blob away from other requests and from the person', async ({
    expect,
  }) => {
    await LoroLoader.initializeLoro();
    const { client, socket, store } = await connectedClient();
    vi.spyOn(client, 'authenticate').mockResolvedValue(undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const toast = vi.spyOn(store, 'notifyError').mockImplementation(() => {});

    const blobs = client.fetchBlobs([new Uint8Array(32).fill(4)], 10);
    const read = client.fetch('did:ad:page');
    const write = client.postCommit(signedCommit());
    await vi.waitFor(() => {
      expect(framesWithTag(socket, Tag.GET)).toHaveLength(1);
      expect(framesWithTag(socket, Tag.COMMIT)).toHaveLength(1);
    });

    socket.receive(encodeError(0, ErrorCode.UNKNOWN, 'Blob not found'));

    expect(warn).toHaveBeenCalledWith('[WS]', 'Blob not found');
    expect(toast).not.toHaveBeenCalled();

    const name = 'https://atomicdata.dev/properties/name';
    const doc = new LoroLoader.Loro.LoroDoc();
    doc.getMap('properties').set(name, 'Page');
    doc.commit();
    socket.receive(
      updateFrame(
        requestIdOf(framesWithTag(socket, Tag.GET)[0]),
        'did:ad:page',
        doc.export({ mode: 'snapshot' }),
      ),
    );
    socket.receive(
      encodeCommitOkSlim(
        requestIdOf(framesWithTag(socket, Tag.COMMIT)[0]),
        'did:ad:commit:sig-abc',
      ),
    );
    expect((await read).get(name)).toBe('Page');
    await expect(write).resolves.toBeDefined();
    await blobs;
    client.close();
  });

  it('still fails what is pending on another uncorrelated error', async ({
    expect,
  }) => {
    const { client, socket, store } = await connectedClient();
    vi.spyOn(client, 'authenticate').mockResolvedValue(undefined);
    const toast = vi.spyOn(store, 'notifyError').mockImplementation(() => {});

    const read = client.fetch('did:ad:page');
    const refused = expect(read).rejects.toThrow('Unsolicited blob response');
    await vi.waitFor(() =>
      expect(framesWithTag(socket, Tag.GET)).toHaveLength(1),
    );
    socket.receive(
      encodeError(0, ErrorCode.UNKNOWN, 'Unsolicited blob response'),
    );

    await refused;
    expect(toast).toHaveBeenCalledExactlyOnceWith('Unsolicited blob response');
    client.close();
  });
});

describe('WSClient during a drive pull', () => {
  const original = globalThis.WebSocket;

  afterEach(() => {
    globalThis.WebSocket = original;
    vi.restoreAllMocks();
  });

  it('posts a commit over HTTP, where the answer does not wait for the pull', async () => {
    const { client, socket, store } = await connectedClient();
    const internals = store as unknown as {
      webSockets: Map<string, WSClient>;
      client: { postCommit: (c: Commit, endpoint: string) => Promise<Commit> };
      sendCommit: (c: Commit, endpoint: string) => Promise<Commit>;
    };
    internals.webSockets.set('https://example.com', client);
    const commit = signedCommit();
    const http = vi
      .spyOn(internals.client, 'postCommit')
      .mockResolvedValue(commit);
    vi.spyOn(client, 'receivingPull', 'get').mockReturnValue(true);

    await internals.sendCommit(commit, 'https://example.com/commit');

    assert(http).toHaveBeenCalledOnce();
    assert(framesWithTag(socket, Tag.COMMIT)).toHaveLength(0);
    client.close();
  });

  it('refreshes a resource that was opened before the worker stored its pulled state', async () => {
    const { client, socket, store } = await connectedClient();
    const drive = 'atomic:workspace';
    const stored = Promise.withResolvers<number>();
    store.setClientDb({
      isReady: true,
      waitForReady: async () => true,
      flush: async () => undefined,
      applyStateUpdates: vi.fn(() => stored.promise),
    } as unknown as ClientDbWorker);
    const merge = vi
      .spyOn(store, 'mergeFromLocalDatabase')
      .mockResolvedValue(undefined);
    const entries = Array.from({ length: 60 }, (_, i) => ({
      subject: `atomic:item-${i}`,
      loroBytes: new Uint8Array([1]),
    }));

    try {
      store.startDriveSync(drive).uploads = 0;
      socket.receive(encodeSyncPush(drive, entries, true));
      // A screen opens one of them from the database, which still holds the
      // state from before the pull.
      const opened = new Resource('atomic:item-7');
      (
        store as unknown as { _resources: Map<string, Resource> }
      )._resources.set(opened.subject, opened);
      stored.resolve(entries.length);

      await vi.waitFor(() =>
        assert(store.hasCompletedDriveSyncFor(drive)).toBe(true),
      );
      assert(merge).toHaveBeenCalledWith(['atomic:item-7']);
    } finally {
      client.close();
    }
  });
});
