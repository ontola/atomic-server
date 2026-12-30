import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { Agent } from './agent.js';
import { BrowserPeerSync } from './browser-peer-sync.js';
import { Tag, encodeAuth } from './ws-v2.js';
import type { Store } from './store.js';

const AUTH_AGENT = 'https://atomicdata.dev/properties/auth/agent';
const BINDING = 'binding';
const CHALLENGE = `${BINDING}:${'c'.repeat(64)}`;

const sent = vi.hoisted(() => [] as Uint8Array[]);
/** What the remote sends after its CHALLENGE, before the channel ends. */
const later = vi.hoisted(() => [] as Uint8Array[]);

const connectionPath = vi.hoisted(() => ({
  asked: false,
  answer: 'direct' as string | Promise<string>,
}));
/** The peer sends back what it got instead of a challenge of its own. */
const echo = vi.hoisted(() => ({ on: false }));
const closed = vi.hoisted(() => vi.fn());

vi.mock('./webrtc-peer.js', () => ({
  WebRtcPeer: class {
    close = closed;
    transport = Promise.resolve({
      send: async (frame: Uint8Array) => void sent.push(frame),
      peerAuthenticated: () => {},
      recv: (() => {
        let served = false;

        return async () => {
          if (served) return later.shift();
          served = true;

          if (echo.on) return sent[0];

          return new Uint8Array([
            Tag.CHALLENGE,
            ...new TextEncoder().encode(CHALLENGE),
          ]);
        };
      })(),
    });
    async connectionPath() {
      connectionPath.asked = true;

      return connectionPath.answer;
    }
    async channelBinding() {
      return BINDING;
    }
    async createOffer() {
      return { type: 'offer', sdp: 'offer' };
    }
  },
}));

class SignalSocket extends EventTarget {
  static OPEN = 1;
  static CONNECTING = 0;
  static instances: SignalSocket[] = [];
  readyState = 1;
  constructor() {
    super();
    SignalSocket.instances.push(this);
  }
  send() {}
  close() {
    this.readyState = 3;
  }
  message(value: object) {
    this.dispatchEvent(
      new MessageEvent('message', { data: JSON.stringify(value) }),
    );
  }
}

let link: BrowserPeerSync | undefined;

beforeEach(() => {
  sent.length = 0;
  later.length = 0;
  connectionPath.asked = false;
  connectionPath.answer = 'direct';
  echo.on = false;
  closed.mockClear();
  SignalSocket.instances = [];
  vi.stubGlobal('WebSocket', SignalSocket);
  vi.stubGlobal('crypto', webcrypto);
});
afterEach(() => {
  link?.close();
  vi.unstubAllGlobals();
});

/** Opens a link to one remote peer; returns the agent it signs with. */
async function connect(): Promise<Agent> {
  const agent = await Agent.generateNonExtractable();
  const db = {
    getResourceWithSnapshot: async () => ({ snapshot: undefined }),
    createPeerSession: async () => 1,
    closePeerSession: async () => {},
  };
  const store = {
    getAgent: () => agent,
    getClientDb: () => db,
  } as unknown as Store;

  link = new BrowserPeerSync(store, {
    drive: 'atomic:drive',
    room: 'a'.repeat(64),
    signalingUrl: 'ws://localhost/webrtc-signal',
  });
  // A peer id that sorts before every other id makes this side the dialer.
  (link as unknown as { peerId: string }).peerId = '0'.repeat(64);
  SignalSocket.instances[0].message({
    type: 'joined',
    peers: ['f'.repeat(64)],
  });

  return agent;
}

/**
 * The browser-peer session (Rust `BrowserPeerSession`) pins the invite issuer
 * and checks ephemeral frames by comparing the AUTH `agent` field with the
 * canonical `atomic:agent:` subject as a string. The `did:ad:agent:` spelling
 * that goes to servers (ATOMIC-BROWSER-36) is therefore refused there with
 * "Unexpected peer identity", and no guest ever joins an unhosted drive.
 */
it('authenticates to a browser peer with the canonical agent subject', async () => {
  const agent = await connect();
  await vi.waitUntil(() => sent.some(frame => frame[0] === Tag.AUTH));

  expect(agent.subject).toMatch(/^atomic:agent:/);
  const frame = sent.find(candidate => candidate[0] === Tag.AUTH)!;
  const auth = JSON.parse(new TextDecoder().decode(frame.subarray(1)));
  expect(auth[AUTH_AGENT]).toBe(agent.subject);
});

/** Opens a link that gets ready; returns the tags of the handled frames. */
async function connectReady(
  peerReconcileDue: () => Promise<boolean>,
): Promise<number[]> {
  const agent = await Agent.generateNonExtractable();
  const handled: number[] = [];
  const db = {
    getResourceWithSnapshot: async () => ({ snapshot: undefined }),
    createPeerSession: async () => 1,
    closePeerSession: async () => {},
    canSendPeerFrame: async () => true,
    peerReconcileDue,
    handlePeerFrame: async (_session: number, frame: Uint8Array) => {
      handled.push(frame[0]);

      return { frames: [], changed: [] };
    },
  };
  const store = {
    getAgent: () => agent,
    getClientDb: () => db,
    subscribePeerFrames: () => () => {},
    computeDriveSyncState: async () => ({
      drive: 'atomic:drive',
      driveHash: 'the-same-on-both-sides',
      peers: ['1', '2'],
      resources: { 'atomic:drive': [3, 1] },
    }),
  } as unknown as Store;
  later.push(encodeAuth('{}'), new Uint8Array([Tag.AUTH_OK]));
  // The channel stays open until the frame is out.
  later.shift = () =>
    (later.length
      ? Array.prototype.shift.call(later)
      : new Promise(() => {})) as Uint8Array;

  link = new BrowserPeerSync(store, {
    drive: 'atomic:drive',
    room: 'a'.repeat(64),
    signalingUrl: 'ws://localhost/webrtc-signal',
  });
  (link as unknown as { peerId: string }).peerId = '0'.repeat(64);
  SignalSocket.instances[0].message({
    type: 'joined',
    peers: ['f'.repeat(64)],
  });

  return handled;
}

const syncs = () => sent.filter(frame => frame[0] === Tag.SYNC);

/**
 * The hash that goes with this `SYNC` lists counters by position, without
 * naming their Loro peers. Two devices that each made one edit apart can hash
 * the same; a peer that got the hash then answers "level" and both edits stay
 * where they were made.
 */
it('sends its version vectors without a drive hash', async () => {
  const handled = await connectReady(async () => true);
  await vi.waitUntil(() => syncs().length > 0);

  const frame = new TextDecoder().decode(syncs()[0]);
  expect(frame).toContain('atomic:drive');
  expect(frame).toContain('{"peers":["1","2"],"resources"');
  expect(frame).not.toContain('the-same-on-both-sides');
  // It says there that it takes the person's own profile.
  expect(handled).toEqual([Tag.AUTH, Tag.AUTH_OK]);
});

it('compares only when the session says that it is time', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const due = vi.fn(async () => true);

  const tick = async () => {
    const asked = due.mock.calls.length;
    vi.advanceTimersByTime(2000);
    await vi.waitUntil(() => due.mock.calls.length > asked);
    // Whatever it decided to send is out by then.
    await new Promise(resolve => setTimeout(resolve, 20));
  };

  try {
    await connectReady(due);
    await vi.waitUntil(() => syncs().length === 1);
    due.mockResolvedValue(false);
    await tick();
    await tick();
    expect(syncs()).toHaveLength(1);

    due.mockResolvedValue(true);
    await tick();
    expect(syncs()).toHaveLength(2);

    // The database is in another tab, of a version without the question.
    due.mockRejectedValue(new Error('Unknown request'));
    await tick();
    expect(syncs()).toHaveLength(3);
  } finally {
    vi.useRealTimers();
  }
});

it('starts nothing for a connection that closed during its last setup step', async () => {
  const agent = await Agent.generateNonExtractable();
  const db = {
    getResourceWithSnapshot: async () => ({ snapshot: undefined }),
    createPeerSession: async () => 1,
    closePeerSession: async () => {},
    handlePeerFrame: async () => ({ frames: [], changed: [] }),
  };
  const subscribePeerFrames = vi.fn(() => () => {});
  const store = {
    getAgent: () => agent,
    getClientDb: () => db,
    subscribePeerFrames,
    computeDriveSyncState: vi.fn(),
  } as unknown as Store;
  later.push(encodeAuth('{}'), new Uint8Array([Tag.AUTH_OK]));
  let answer = (_path: string) => {};
  connectionPath.answer = new Promise<string>(resolve => (answer = resolve));

  link = new BrowserPeerSync(store, {
    drive: 'atomic:drive',
    room: 'a'.repeat(64),
    signalingUrl: 'ws://localhost/webrtc-signal',
  });
  (link as unknown as { peerId: string }).peerId = '0'.repeat(64);
  SignalSocket.instances[0].message({
    type: 'joined',
    peers: ['f'.repeat(64)],
  });
  await vi.waitUntil(() => connectionPath.asked);
  const interval = vi.spyOn(globalThis, 'setInterval');
  link.close();
  answer('direct');
  await new Promise(resolve => setTimeout(resolve, 20));

  expect(subscribePeerFrames).not.toHaveBeenCalled();
  expect(interval).not.toHaveBeenCalled();
  interval.mockRestore();
});

it('does not answer its own challenge', async () => {
  echo.on = true;
  await connect();
  await vi.waitUntil(() => closed.mock.calls.length > 0);

  expect(sent.map(frame => frame[0])).toEqual([Tag.CHALLENGE]);
});

/** Opens a link to `peer` for a drive that is here, with an invite to edit. */
async function askToEdit(peer: string, canWrite: boolean, asksToEdit = true) {
  const agent = await Agent.generateNonExtractable();
  const createPeerSession = vi.fn(async (..._args: unknown[]) => 1);
  const db = {
    getResourceWithSnapshot: async () => ({ snapshot: new Uint8Array([1]) }),
    createPeerSession,
    closePeerSession: async () => {},
    handlePeerFrame: async () => ({ frames: [], changed: [] }),
  };
  const store = {
    getAgent: () => agent,
    getClientDb: () => db,
    getResource: async () => ({ canWrite: async () => [canWrite, undefined] }),
  } as unknown as Store;
  later.push(encodeAuth(JSON.stringify({ [AUTH_AGENT]: peer })));

  link = new BrowserPeerSync(store, {
    drive: 'atomic:drive',
    room: 'a'.repeat(64),
    signalingUrl: 'ws://localhost/webrtc-signal',
    expectedPeer: 'atomic:agent:owner',
    invitation: 'the-invite',
    asksToEdit,
  });
  (link as unknown as { peerId: string }).peerId = '0'.repeat(64);

  /** What the next connection to the peer proves itself with. */
  const nextAuth = async () => {
    const before = sent.length;
    const [socket] = SignalSocket.instances;
    socket.message({ type: 'left', peer: 'f'.repeat(64) });
    socket.message({ type: 'joined', peers: ['f'.repeat(64)] });
    const auths = () => sent.slice(before).filter(f => f[0] === Tag.AUTH);
    await vi.waitUntil(() => auths().length > 0);

    return JSON.parse(new TextDecoder().decode(auths()[0].subarray(1)));
  };

  return { nextAuth, createPeerSession };
}

it('asks who made an invite for the right to edit a drive that is here', async () => {
  const { nextAuth, createPeerSession } = await askToEdit(
    'did:ad:agent:owner',
    false,
  );
  expect((await nextAuth()).browserInvite).toBe('the-invite');
  // The rights of the drive decide who may join, not the invite.
  expect(createPeerSession.mock.calls[0][1]).toBeUndefined();

  // Only once: the owner may take the right back.
  later.push(
    encodeAuth(JSON.stringify({ [AUTH_AGENT]: 'atomic:agent:owner' })),
  );
  expect((await nextAuth()).browserInvite).toBeUndefined();
});

it('keeps an invite from everyone who did not make it', async () => {
  const { nextAuth } = await askToEdit('atomic:agent:member', false);
  const auth = await nextAuth();
  expect(auth[AUTH_AGENT]).toMatch(/^atomic:agent:/);
  expect(auth.browserInvite).toBeUndefined();
});

it.each([
  ['who can edit already', true, true],
  ['when a saved link is resumed', false, false],
])('does not use an invite again %s', async (_when, canWrite, asksToEdit) => {
  const { nextAuth } = await askToEdit(
    'atomic:agent:owner',
    canWrite,
    asksToEdit,
  );
  expect((await nextAuth()).browserInvite).toBeUndefined();
});
