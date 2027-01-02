import { expect, it, vi } from 'vitest';
import { WebRtcTransport } from './webrtc-transport.js';
import { Tag } from './ws-v2.js';
class Channel extends EventTarget {
  ordered = true;
  maxRetransmits = null;
  maxPacketLifeTime = null;
  binaryType = 'arraybuffer';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  readyState = 'open';
  sent: ArrayBuffer[] = [];
  peer?: Channel;
  send(data: ArrayBuffer) {
    this.sent.push(data);
    this.peer?.dispatchEvent(new MessageEvent('message', { data }));
  }
  close() {
    this.readyState = 'closed';
    this.dispatchEvent(new Event('close'));
  }
}

function pair() {
  const a = new Channel();
  const b = new Channel();
  a.peer = b;
  b.peer = a;

  return {
    a,
    b,
    sender: new WebRtcTransport(a as unknown as RTCDataChannel, () => 16),
    receiver: new WebRtcTransport(b as unknown as RTCDataChannel),
  };
}

it('reassembles fragmented frames and serializes concurrent sends', async () => {
  const { a, sender, receiver } = pair();
  const large = Uint8Array.from({ length: 1000 }, (_, i) => i % 256);
  await Promise.all([
    sender.send(large),
    sender.send(new Uint8Array([19, 42])),
  ]);
  expect(await receiver.recv()).toEqual(large);
  expect(await receiver.recv()).toEqual(new Uint8Array([19, 42]));
  expect(a.sent.every(frame => frame.byteLength <= 16)).toBe(true);
});
it('snapshots caller buffers', async () => {
  const { sender, receiver } = pair();
  const frame = new Uint8Array([1]);
  const sent = sender.send(frame);
  frame.fill(9);
  await sent;
  expect(await receiver.recv()).toEqual(new Uint8Array([1]));
});
it('cancels a backpressured write on close', async () => {
  const { a, sender } = pair();
  a.bufferedAmount = 200_000;
  const rejected = expect(sender.send(new Uint8Array([1]))).rejects.toThrow(
    'closed',
  );
  await Promise.resolve();
  expect(a.sent).toHaveLength(0);
  sender.close();
  await rejected;
});
it('resumes when the buffer drains', async () => {
  const { a, sender, receiver } = pair();
  a.bufferedAmount = 200_000;
  const sent = sender.send(new Uint8Array([1]));
  await Promise.resolve();
  a.bufferedAmount = 0;
  a.dispatchEvent(new Event('bufferedamountlow'));
  await sent;
  expect(await receiver.recv()).toEqual(new Uint8Array([1]));
});
it('rejects oversized frames before allocating the payload', async () => {
  const { b, receiver } = pair();
  const data = new ArrayBuffer(4);
  new DataView(data).setUint32(0, 0xffffffff);
  b.dispatchEvent(new MessageEvent('message', { data }));
  await expect(receiver.recv()).rejects.toThrow('size');
  expect(b.readyState).toBe('closed');
});
it('rejects truncated frames and resolves clean EOF', async () => {
  const { b, receiver } = pair();
  const data = new ArrayBuffer(4);
  new DataView(data).setUint32(0, 20);
  b.dispatchEvent(new MessageEvent('message', { data }));
  b.close();
  await expect(receiver.recv()).rejects.toThrow('Truncated');
  const clean = pair();
  const pending = clean.receiver.recv();
  clean.receiver.close();
  expect(await pending).toBeNull();
});
it('refuses unreliable channels', () => {
  const a = new Channel();
  a.ordered = false;
  expect(() => new WebRtcTransport(a as unknown as RTCDataChannel)).toThrow(
    'reliable',
  );
});

it('bounds queued outbound frames while backpressured', async () => {
  const channel = new Channel();
  channel.bufferedAmount = 200_000;
  const pipe = new WebRtcTransport(
    channel as unknown as RTCDataChannel,
    () => 16,
    4,
    4,
  );
  const pending = pipe.send(new Uint8Array([1, 2, 3]));
  const rejected = expect(pending).rejects.toThrow('closed');
  await expect(pipe.send(new Uint8Array([4, 5]))).rejects.toThrow('queue full');
  pipe.close();
  await rejected;
});

it('bounds the receive queue and rejects frame overflow', async () => {
  const channel = new Channel();
  const pipe = new WebRtcTransport(
    channel as unknown as RTCDataChannel,
    () => 16,
    4,
    4,
  );

  const send = (length: number, payload: number[]) => {
    const bytes = new Uint8Array(4 + payload.length);
    new DataView(bytes.buffer).setUint32(0, length);
    bytes.set(payload, 4);
    channel.dispatchEvent(new MessageEvent('message', { data: bytes.buffer }));
  };

  send(3, [1, 2, 3]);
  send(3, [4, 5, 6]);
  await expect(pipe.recv()).rejects.toThrow('queue full');
  const other = pair();
  const bytes = new Uint8Array([0, 0, 0, 1, 2, 3]);
  other.b.dispatchEvent(new MessageEvent('message', { data: bytes.buffer }));
  await expect(other.receiver.recv()).rejects.toThrow('overflow');
});

const MIB = 1024 * 1024;

/** What the other side sends, in messages of 16 KiB. */
function arrive(channel: Channel, frame: Uint8Array, declared = frame.length) {
  const wire = new Uint8Array(frame.length + 4);
  new DataView(wire.buffer).setUint32(0, declared);
  wire.set(frame, 4);

  for (let at = 0; at < wire.length; at += 16 * 1024) {
    const data = wire.slice(at, at + 16 * 1024).buffer;
    channel.dispatchEvent(new MessageEvent('message', { data }));
  }
}

it('takes no more than an AUTH until the peer is authenticated', async () => {
  const { b, receiver } = pair();
  arrive(b, new Uint8Array(8192));
  expect(await receiver.recv()).toHaveLength(8192);
  // The peer hears it is authenticated after this, so what it sends next fits.
  receiver.peerAuthenticated();
  arrive(b, new Uint8Array(8193));
  expect(await receiver.recv()).toHaveLength(8193);

  const other = pair();
  arrive(other.b, new Uint8Array(8193));
  await expect(other.receiver.recv()).rejects.toThrow('size');

  // One key log may come first, the AUTH can need it.
  const withLog = pair();
  const log = new Uint8Array(40_000);
  log[0] = Tag.AGENT_LOG;
  arrive(withLog.b, log);
  arrive(withLog.b, new Uint8Array(100));
  expect(await withLog.receiver.recv()).toHaveLength(40_000);
  expect(await withLog.receiver.recv()).toHaveLength(100);
  arrive(withLog.b, log);
  await expect(withLog.receiver.recv()).rejects.toThrow('size');

  // Nor many small ones that nobody handles.
  const flood = pair();
  for (let i = 0; i < 5; i++) arrive(flood.b, new Uint8Array(8192));
  await expect(flood.receiver.recv()).rejects.toThrow('queue full');
});

it('lets a first copy with several photos wait', async () => {
  const { b, receiver } = pair();
  receiver.peerAuthenticated();
  const photos = [6, 6, 6, 6, 16].map((size, i) =>
    new Uint8Array(size * MIB).fill(i + 1),
  );
  for (const photo of photos) arrive(b, photo);

  for (const photo of photos) {
    const got = await receiver.recv();
    expect(got).toHaveLength(photo.length);
    expect(got![photo.length - 1]).toBe(photo[0]);
  }

  expect(b.readyState).toBe('open');
});

it('leaves out what is too large or too much, and goes on', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { a, b, sender, receiver } = pair();
  receiver.peerAuthenticated();
  const next = new Uint8Array([7]);
  arrive(b, new Uint8Array(16 * MIB + 1));
  arrive(b, next);
  expect(await receiver.recv()).toEqual(next);

  for (let i = 0; i < 5; i++) arrive(b, new Uint8Array(16 * MIB).fill(i + 1));
  for (let i = 0; i < 4; i++) expect((await receiver.recv())![0]).toBe(i + 1);
  arrive(b, next);
  expect(await receiver.recv()).toEqual(next);

  await sender.send(new Uint8Array(16 * MIB + 1));
  expect(a.sent).toHaveLength(0);
  expect(warn).toHaveBeenCalledTimes(3);
  expect(b.readyState).toBe('open');

  // The end of the channel halfway such a frame is not a clean one.
  arrive(b, new Uint8Array(3), 17 * MIB);
  b.close();
  await expect(receiver.recv()).rejects.toThrow('Truncated');
  warn.mockRestore();
});
