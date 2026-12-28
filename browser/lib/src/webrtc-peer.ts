import { WebRtcTransport } from './webrtc-transport.js';
import { asError } from './error.js';

const PROTOCOL = 'atomic-sync-v2-framed-v1';

/** How long to go on looking for ways to reach this device. Chromium never
 * says it is done on a machine without IPv6, and a STUN or TURN server that
 * does not answer takes 10 to 40 seconds. */
const GATHERING_MS = 10_000;

/** The same once there is an address from outside this network. A relay takes a
 * few round trips more than the first of those. */
const GATHERING_AFTER_OUTSIDE_MS = 2_000;

/** The same once there is an address of any kind, when no server is asked. */
const GATHERING_AFTER_LOCAL_MS = 500;

/** Explicit, non-trickle offer/answer pairing. Exchange the returned SDP through
 * a user-selected signaling channel. This establishes transport, not authority. */
export class WebRtcPeer {
  readonly transport: Promise<WebRtcTransport>;
  private readonly connection: RTCPeerConnection;
  /** Servers are asked for an address from outside this network. */
  private readonly asksServers: boolean;
  private resolve!: (transport: WebRtcTransport) => void;
  private reject!: (error: Error) => void;
  private channel?: RTCDataChannel;
  private pipe?: WebRtcTransport;
  private closed = false;
  private readonly timer: ReturnType<typeof setTimeout>;
  private readonly cancelGathering = new Set<() => void>();

  constructor(configuration: RTCConfiguration = {}, timeoutMs = 60_000) {
    this.connection = new RTCPeerConnection(configuration);
    this.asksServers = !!configuration.iceServers?.length;
    this.transport = new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
    // Pairing can fail while the caller is still exchanging SDP.
    void this.transport.catch(() => {});
    this.timer = setTimeout(
      () =>
        this.close(
          new Error(
            'Could not open a direct connection (no route between the two browsers)',
          ),
        ),
      timeoutMs,
    );
    this.connection.addEventListener('datachannel', event =>
      this.attach(event.channel),
    );
    this.connection.addEventListener('connectionstatechange', () => {
      if (
        this.connection.connectionState === 'failed' ||
        this.connection.connectionState === 'closed'
      ) {
        this.close(
          new Error(
            this.connection.connectionState === 'failed'
              ? 'Could not open a direct connection (no route between the two browsers)'
              : 'WebRTC connection closed',
          ),
        );
      }
    });
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    this.attach(
      this.connection.createDataChannel('atomic-sync', {
        ordered: true,
        protocol: PROTOCOL,
      }),
    );

    return this.localDescription(await this.connection.createOffer());
  }

  async acceptOffer(
    offer: RTCSessionDescriptionInit,
  ): Promise<RTCSessionDescriptionInit> {
    if (offer.type !== 'offer') throw new Error('Expected a WebRTC offer');
    await this.connection.setRemoteDescription(offer);

    return this.localDescription(await this.connection.createAnswer());
  }

  async acceptAnswer(answer: RTCSessionDescriptionInit): Promise<void> {
    if (answer.type !== 'answer') throw new Error('Expected a WebRTC answer');
    await this.connection.setRemoteDescription(answer);
  }

  /** Bind Atomic authentication to both DTLS certificates, independently of signaling. */
  async channelBinding(): Promise<string> {
    const fingerprints = [
      this.connection.localDescription?.sdp,
      this.connection.remoteDescription?.sdp,
    ]
      .map(sdp => {
        const values = [...(sdp ?? '').matchAll(/^a=fingerprint:(.+)$/gm)].map(
          match => match[1].trim(),
        );
        if (!values.length)
          throw new Error('Missing WebRTC certificate fingerprint');

        return [...new Set(values)].sort().join(',');
      })
      .sort()
      .join('|');
    const hash = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(fingerprints),
    );

    return Array.from(new Uint8Array(hash), byte =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
  }

  async connectionPath(): Promise<'direct' | 'relayed' | 'unknown'> {
    const stats = await this.connection.getStats();

    for (const report of stats.values()) {
      if (
        report.type === 'candidate-pair' &&
        report.state === 'succeeded' &&
        report.nominated
      ) {
        const local = stats.get(report.localCandidateId);
        const remote = stats.get(report.remoteCandidateId);

        return local?.candidateType === 'relay' ||
          remote?.candidateType === 'relay'
          ? 'relayed'
          : 'direct';
      }
    }

    return 'unknown';
  }

  close(error = new Error('WebRTC peer closed')): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    for (const cancel of this.cancelGathering) cancel();
    this.reject(error);
    this.pipe?.close();
    this.channel?.close();
    this.connection.close();
  }

  private attach(channel: RTCDataChannel): void {
    if (this.channel || this.closed || channel.protocol !== PROTOCOL) {
      channel.close();
      this.close(new Error('Unexpected WebRTC data channel'));

      return;
    }

    this.channel = channel;
    channel.addEventListener('close', () => queueMicrotask(() => this.close()));
    channel.addEventListener('error', () =>
      this.close(new Error('WebRTC data channel failed')),
    );
    channel.addEventListener(
      'open',
      () => {
        if (this.closed) return;

        try {
          this.pipe = new WebRtcTransport(
            channel,
            () => this.connection.sctp?.maxMessageSize ?? 16 * 1024,
          );
          clearTimeout(this.timer);
          this.resolve(this.pipe);
        } catch (error) {
          this.close(asError(error));
        }
      },
      { once: true },
    );
  }

  private async localDescription(
    description: RTCSessionDescriptionInit,
  ): Promise<RTCSessionDescriptionInit> {
    // Listening before it starts, so no candidate is missed.
    const gathered = this.gathered();
    // Setting the description can fail first.
    void gathered.catch(() => {});
    await this.connection.setLocalDescription(description);
    await gathered;
    const local = this.connection.localDescription;
    if (!local) throw new Error('Missing WebRTC local description');

    return { type: local.type, sdp: local.sdp };
  }

  /** Resolves once the local description holds every candidate, or enough of
   * them: see the times above. */
  private gathered(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let enough: ReturnType<typeof setTimeout> | undefined;

      const cleanup = () => {
        clearTimeout(limit);
        clearTimeout(enough);
        this.connection.removeEventListener('icegatheringstatechange', check);
        this.connection.removeEventListener('icecandidate', found);
        this.cancelGathering.delete(cancel);
      };

      const cancel = () => {
        cleanup();
        reject(new Error('WebRTC pairing closed'));
      };

      const finish = () => {
        cleanup();
        resolve();
      };

      const check = () => {
        if (this.closed) cancel();
        else if (this.connection.iceGatheringState === 'complete') finish();
      };

      const found = ({ candidate }: RTCPeerConnectionIceEvent) => {
        if (enough || !candidate?.candidate) return;
        const outside = / typ (srflx|relay)/.test(candidate.candidate);
        if (this.asksServers && !outside) return;
        enough = setTimeout(
          finish,
          outside ? GATHERING_AFTER_OUTSIDE_MS : GATHERING_AFTER_LOCAL_MS,
        );
      };

      const limit = setTimeout(finish, GATHERING_MS);
      this.cancelGathering.add(cancel);
      this.connection.addEventListener('icegatheringstatechange', check);
      this.connection.addEventListener('icecandidate', found);
      check();
    });
  }
}
