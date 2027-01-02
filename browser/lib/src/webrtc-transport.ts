import { asError } from './error.js';
import { MAX_AGENT_LOG_FRAME, Tag } from './ws-v2.js';

/** The largest frame, both ways. As in `lib/src/sync/webrtc/framing.rs`. */
const MAX_FRAME = 16 * 1024 * 1024;

/** The largest frame a peer has to send before it is authenticated (its
 * `AUTH`). One key log (`AGENT_LOG`), which can be needed to check that `AUTH`,
 * may be larger. As in `framing.rs`. */
const MAX_FRAME_BEFORE_AUTH = 8192;

/** How many of the largest frames may wait to be handled. A page cannot leave
 * a data channel unread, as a native node does to slow the peer down, and a
 * first copy with photos is several times the largest frame. */
const FRAMES_WAITING = 4;

/** Reliable, ordered Atomic frame transport. Authentication belongs to the sync
 * session: an open data channel is never evidence of drive access. */
export class WebRtcTransport {
  private readonly pending: Uint8Array[] = [];
  private readonly readers: Array<{
    resolve: (frame: Uint8Array | null) => void;
    reject: (error: Error) => void;
  }> = [];
  private queuedBytes = 0;
  private sendingBytes = 0;
  private partial?: Uint8Array;
  private offset = 0;
  /** Bytes still to come of a frame that is left out. */
  private skipping = 0;
  private authenticated = false;
  /** Bytes of the key log that came before authentication. */
  private earlyLog = 0;
  private ended = false;
  private failure?: Error;
  private sending: Promise<void> = Promise.resolve();
  private readonly cancellations = new Set<(error: Error) => void>();

  constructor(
    private readonly channel: RTCDataChannel,
    private readonly maxMessageSize: () => number = () => 16 * 1024,
    private readonly maxFrameBytes: number = MAX_FRAME,
    private readonly maxWaitingBytes: number = FRAMES_WAITING * maxFrameBytes,
  ) {
    if (
      !channel.ordered ||
      channel.maxRetransmits !== null ||
      channel.maxPacketLifeTime !== null
    ) {
      throw new Error('Atomic sync requires an ordered, reliable data channel');
    }

    if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes < 1) {
      throw new Error('Invalid Atomic frame budget');
    }

    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = 64 * 1024;
    channel.addEventListener('message', this.onMessage);
    channel.addEventListener('close', this.onClose);
    channel.addEventListener('error', this.onError);
  }

  /** Accept frames of the full size from now on. Call it before the peer hears
   * that it is authenticated: it sends nothing large until then. */
  peerAuthenticated(): void {
    this.authenticated = true;
  }

  /** Frames are length-prefixed and fragmented below SCTP's negotiated limit.
   * One that no peer accepts is left out, so that a single huge resource does
   * not end the sync of the rest of the drive. */
  send(frame: Uint8Array): Promise<void> {
    if (frame.length === 0) {
      return Promise.reject(new Error('Invalid Atomic frame size'));
    }

    if (frame.length > this.maxFrameBytes) {
      this.warnSkipped('not sent', frame.length);

      return Promise.resolve();
    }

    if (this.ended)
      return Promise.reject(
        this.failure ?? new Error('WebRTC transport closed'),
      );

    if (this.sendingBytes + frame.length > this.maxWaitingBytes) {
      return Promise.reject(new Error('Atomic send queue full'));
    }

    this.sendingBytes += frame.length;
    // Snapshot before queuing: callers may reuse their encoding buffer.
    const copy = frame.slice();
    const operation = this.sending
      .then(() => this.write(copy))
      .finally(() => {
        this.sendingBytes -= copy.length;
      });
    this.sending = operation.catch(() => {});

    return operation;
  }

  recv(): Promise<Uint8Array | null> {
    const frame = this.pending.shift();

    if (frame) {
      this.queuedBytes -= frame.length;

      return Promise.resolve(frame);
    }

    if (this.failure) return Promise.reject(this.failure);
    if (this.ended) return Promise.resolve(null);

    return new Promise((resolve, reject) =>
      this.readers.push({ resolve, reject }),
    );
  }

  close(): void {
    this.finish();
  }

  private async write(frame: Uint8Array): Promise<void> {
    const wire = new Uint8Array(frame.length + 4);
    new DataView(wire.buffer).setUint32(0, frame.length);
    wire.set(frame, 4);
    const negotiated = this.maxMessageSize();
    // Zero means unlimited in RTCSctpTransport; use conservative chunks anyway.
    const size = Math.min(16 * 1024, negotiated || 16 * 1024);
    if (!Number.isInteger(size) || size < 4)
      throw new Error('Invalid SCTP message size');

    try {
      for (let offset = 0; offset < wire.length; offset += size) {
        if (this.ended)
          throw this.failure ?? new Error('WebRTC transport closed');
        if (this.channel.readyState !== 'open')
          throw new Error('WebRTC channel is not open');
        if (this.channel.bufferedAmount > 128 * 1024)
          await this.waitForBuffer();
        this.channel.send(wire.slice(offset, offset + size).buffer);
      }
    } catch (error) {
      // A partial frame cannot be retried on this stream without corrupting it.
      this.finish(asError(error));
      throw error;
    }
  }

  private waitForBuffer(): Promise<void> {
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        this.channel.removeEventListener('bufferedamountlow', ready);
        this.cancellations.delete(cancel);
      };

      const ready = () => {
        cleanup();
        resolve();
      };

      const cancel = (error: Error) => {
        cleanup();
        reject(error);
      };

      this.cancellations.add(cancel);
      this.channel.addEventListener('bufferedamountlow', ready);
      if (this.ended)
        cancel(this.failure ?? new Error('WebRTC transport closed'));
      else if (
        this.channel.bufferedAmount <= this.channel.bufferedAmountLowThreshold
      )
        ready();
    });
  }

  private warnSkipped(what: string, bytes: number): void {
    console.warn(`[webrtc] a frame of ${bytes} bytes was ${what}`);
  }

  /** Whether to take in a frame of `length` bytes. One that is left out after
   * authentication is made up for by the next reconcile. */
  private admits(length: number, tag: number | undefined): boolean {
    if (!length) throw new Error('Invalid Atomic frame size');
    const waiting = length + this.queuedBytes;

    if (!this.authenticated) {
      const maxFrame = Math.min(this.maxFrameBytes, MAX_FRAME_BEFORE_AUTH);

      if (length > maxFrame) {
        if (
          tag !== Tag.AGENT_LOG ||
          this.earlyLog ||
          length > MAX_AGENT_LOG_FRAME
        )
          throw new Error('Invalid Atomic frame size');
        this.earlyLog = length;

        return true;
      }

      if (
        waiting - this.earlyLog >
        Math.min(this.maxWaitingBytes, FRAMES_WAITING * MAX_FRAME_BEFORE_AUTH)
      )
        throw new Error('Atomic receive queue full');

      return true;
    }

    return length <= this.maxFrameBytes && waiting <= this.maxWaitingBytes;
  }

  private readonly onMessage = (event: MessageEvent): void => {
    if (this.ended) return;

    try {
      if (!(event.data instanceof ArrayBuffer))
        throw new Error('Expected binary Atomic frame');
      const bytes = new Uint8Array(event.data);
      let start = 0;

      if (this.skipping) {
        if (bytes.length > this.skipping)
          throw new Error('Atomic frame overflow');
        this.skipping -= bytes.length;

        return;
      }

      if (!this.partial) {
        if (bytes.length < 4) throw new Error('Missing Atomic frame length');
        const length = new DataView(bytes.buffer).getUint32(0);

        if (!this.admits(length, bytes[4])) {
          if (bytes.length - 4 > length)
            throw new Error('Atomic frame overflow');
          this.warnSkipped('left out', length);
          this.skipping = length - (bytes.length - 4);

          return;
        }

        this.partial = new Uint8Array(length);
        this.offset = 0;
        start = 4;
      }

      if (bytes.length - start > this.partial.length - this.offset)
        throw new Error('Atomic frame overflow');
      this.partial.set(bytes.subarray(start), this.offset);
      this.offset += bytes.length - start;

      if (this.offset === this.partial.length) {
        const frame = this.partial;
        this.partial = undefined;
        const reader = this.readers.shift();

        if (reader) reader.resolve(frame);
        else {
          this.pending.push(frame);
          this.queuedBytes += frame.length;
        }
      }
    } catch (error) {
      this.finish(asError(error));
    }
  };

  private readonly onClose = (): void => {
    this.finish(
      this.partial || this.skipping
        ? new Error('Truncated Atomic frame')
        : undefined,
    );
  };
  private readonly onError = (): void => {
    this.finish(new Error('WebRTC data channel failed'));
  };

  private finish(error?: Error): void {
    if (this.ended) return;
    this.ended = true;
    this.failure = error;
    this.partial = undefined;
    this.channel.removeEventListener('message', this.onMessage);
    this.channel.removeEventListener('close', this.onClose);
    this.channel.removeEventListener('error', this.onError);
    for (const cancel of this.cancellations)
      cancel(error ?? new Error('WebRTC transport closed'));

    for (const reader of this.readers.splice(0)) {
      if (error) reader.reject(error);
      else reader.resolve(null);
    }

    if (error) {
      this.pending.length = 0;
      this.queuedBytes = 0;
    }

    this.channel.close();
  }
}
