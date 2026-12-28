import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WebRtcPeer } from './webrtc-peer.js';

const HOST = 'candidate:1 1 udp 1 192.0.2.1 5000 typ host';
const OUTSIDE = 'candidate:2 1 udp 1 198.51.100.1 5000 typ srflx';

/** A connection that gathers what the test tells it to. */
class Connection extends EventTarget {
  static last: Connection;
  iceGatheringState = 'new';
  connectionState = 'new';
  localDescription?: { type: string; sdp: string };
  constructor() {
    super();
    Connection.last = this;
  }
  createDataChannel(_: string, options: { protocol: string }) {
    return Object.assign(new EventTarget(), { ...options, close: () => {} });
  }
  async createOffer() {
    return { type: 'offer', sdp: 'v=0' };
  }
  async setLocalDescription(description: { type: string; sdp: string }) {
    this.localDescription = description;
    this.iceGatheringState = 'gathering';
  }
  close() {}
  find(candidate: string) {
    this.localDescription!.sdp += `\n${candidate}`;
    this.dispatchEvent(
      Object.assign(new Event('icecandidate'), { candidate: { candidate } }),
    );
  }
  complete() {
    this.iceGatheringState = 'complete';
    this.dispatchEvent(new Event('icegatheringstatechange'));
  }
}

let peer: WebRtcPeer;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('RTCPeerConnection', Connection);
});
afterEach(() => {
  peer.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function offer(iceServers: RTCIceServer[] = []) {
  peer = new WebRtcPeer({ iceServers });
  const result: { sdp?: string; error?: Error } = {};
  peer.createOffer().then(
    description => (result.sdp = description.sdp),
    error => (result.error = error),
  );
  await vi.advanceTimersByTimeAsync(0);

  return result;
}

const servers = [{ urls: 'stun:stun.example' }];

it('has every address when gathering ends', async () => {
  const result = await offer(servers);
  Connection.last.find(HOST);
  await vi.advanceTimersByTimeAsync(400);
  expect(result.sdp).toBeUndefined();
  Connection.last.find(OUTSIDE);
  Connection.last.complete();
  await vi.advanceTimersByTimeAsync(0);
  expect(result.sdp).toContain('host');
  expect(result.sdp).toContain('srflx');
});

it('goes with the addresses so far when gathering never ends', async () => {
  const result = await offer();
  Connection.last.find(HOST);
  await vi.advanceTimersByTimeAsync(400);
  expect(result.sdp).toBeUndefined();
  await vi.advanceTimersByTimeAsync(100);
  expect(result.sdp).toContain('host');
});

it('gives the servers time to answer, but not forever', async () => {
  const slow = await offer(servers);
  Connection.last.find(HOST);
  await vi.advanceTimersByTimeAsync(5000);
  expect(slow.sdp).toBeUndefined();
  Connection.last.find(OUTSIDE);
  await vi.advanceTimersByTimeAsync(2000);
  expect(slow.sdp).toContain('srflx');
  peer.close();

  const silent = await offer(servers);
  Connection.last.find(HOST);
  await vi.advanceTimersByTimeAsync(9999);
  expect(silent.sdp).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1);
  expect(silent.sdp).toContain('host');
});

it('stops waiting when the peer is closed', async () => {
  const result = await offer();
  peer.close();
  await vi.advanceTimersByTimeAsync(0);
  expect(result.error?.message).toBe('WebRTC pairing closed');
});
