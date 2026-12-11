import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { Agent } from './agent.js';
import { BrowserPeerSync } from './browser-peer-sync.js';
import { Tag } from './ws-v2.js';
import { Store } from './store.js';

const AUTH_AGENT = 'https://atomicdata.dev/properties/auth/agent';
const BINDING = 'binding';
const CHALLENGE = `${BINDING}:${'c'.repeat(64)}`;

const sent = vi.hoisted(() => [] as Uint8Array[]);
const incoming: Uint8Array[] = [];

vi.mock('./webrtc-peer.js', () => ({
  WebRtcPeer: class {
    private disconnected?: (value: undefined) => void;
    close() {
      this.disconnected?.(undefined);
    }
    transport = Promise.resolve({
      send: async (frame: Uint8Array) => void sent.push(frame),
      recv: async () =>
        incoming.shift() ??
        new Promise<undefined>(resolve => {
          this.disconnected = resolve;
        }),
    });
    async connectionPath() {
      return 'direct';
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
  incoming.length = 0;
  incoming.push(
    new Uint8Array([Tag.CHALLENGE, ...new TextEncoder().encode(CHALLENGE)]),
  );
  SignalSocket.instances = [];
  vi.stubGlobal('WebSocket', SignalSocket);
  vi.stubGlobal('crypto', webcrypto);
});
afterEach(() => {
  link?.close();
  vi.unstubAllGlobals();
});

function dial(store: Store) {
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
}

/**
 * The browser-peer session (Rust `BrowserPeerSession`) pins the invite issuer
 * and checks ephemeral frames by comparing the AUTH `agent` field with the
 * canonical `atomic:agent:` subject as a string. The `did:ad:agent:` spelling
 * that goes to servers (ATOMIC-BROWSER-36) is therefore refused there with
 * "Unexpected peer identity", and no guest ever joins an unhosted drive.
 */
it('authenticates to a browser peer with the canonical agent subject', async () => {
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

  dial(store);
  await vi.waitUntil(() => sent.some(frame => frame[0] === Tag.AUTH));

  expect(agent.subject).toMatch(/^atomic:agent:/);
  const frame = sent.find(candidate => candidate[0] === Tag.AUTH)!;
  const auth = JSON.parse(new TextDecoder().decode(frame.subarray(1)));
  expect(auth[AUTH_AGENT]).toBe(agent.subject);
});

it.each([
  {
    name: 'capable peer and a readable definition',
    capable: true,
    attach: true,
  },
  {
    name: 'capable peer without a readable definition',
    capable: true,
    attach: false,
  },
  { name: 'legacy peer', capable: false, attach: false },
])('sends one live commit to a $name', async ({ capable, attach }) => {
  const agent = await Agent.generateNonExtractable();
  const wrapped = Uint8Array.of(Tag.COMMIT_PROPERTIES, 0x41);
  const db = {
    createPeerSession: async () => 1,
    closePeerSession: async () => {},
    getResourceWithSnapshot: async () => ({ snapshot: undefined }),
    handlePeerFrame: async () => ({ frames: [], changed: [] }),
    canSendPeerFrame: async () => true,
    commitWithProperties: vi.fn(async () => (attach ? wrapped : undefined)),
  };
  const store = new Store({ agent, noServer: true, inMemory: true });
  vi.spyOn(store, 'getClientDb').mockReturnValue(db as never);
  const subscribed = vi.spyOn(store, 'subscribePeerFrames');
  incoming.push(
    Uint8Array.of(Tag.AUTH, ...new TextEncoder().encode('{}')),
    Uint8Array.of(
      Tag.AUTH_OK,
      ...(capable ? new TextEncoder().encode('["commit-properties"]') : []),
    ),
  );
  dial(store);
  await vi.waitFor(() => expect(subscribed).toHaveBeenCalledOnce());

  store.publishPeerCommit({
    subject: 'atomic:drive',
    signer: agent.subject!,
    createdAt: 123,
    signature: 'test',
    loroUpdate: Uint8Array.of(7, 8),
  });
  const expectedTag = attach ? Tag.COMMIT_PROPERTIES : Tag.COMMIT;
  await vi.waitUntil(() => sent.some(frame => frame[0] === expectedTag));
  expect(
    sent.filter(
      frame => frame[0] === Tag.COMMIT_PROPERTIES || frame[0] === Tag.COMMIT,
    ),
  ).toHaveLength(1);

  if (capable) {
    expect(db.commitWithProperties).toHaveBeenCalledWith(
      1,
      'atomic:drive',
      expect.any(Uint8Array),
    );
  } else {
    expect(db.commitWithProperties).not.toHaveBeenCalled();
  }
});
