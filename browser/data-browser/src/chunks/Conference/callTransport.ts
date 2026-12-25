// @wc-ignore-file
import { joinRoom } from 'trystero/nostr';
import { hasManagedApi, managedFetch } from '../../helpers/managed/api';
import {
  CallRefused,
  roomId,
  sendNamed,
  type MeetingName,
} from './meetingAccess';

/** Namespaces our rooms on the public signaling relays. */
const APP_ID = 'dev.atomicdata.conference';
const TOKEN_TIMEOUT_MS = 4000;
/** With a statement there is no peer-to-peer call to go to instead. */
const ACCESS_TIMEOUT_MS = 10_000;

export interface PeerState {
  /** The peer's atomic agent subject, once known. */
  agent?: string;
  stream?: MediaStream;
}

/** LiveKit's server (SFU), or directly between the participants. */
export type CallTransport = 'livekit' | 'mesh';

export interface CallContext {
  /** Subject of the meeting resource; both transports derive the room from it. */
  subject: string;
  agentSubject?: string;
  /** Our own camera/mic, already acquired. */
  stream: MediaStream;
  setPeer: (id: string, patch: PeerState) => void;
  removePeer: (id: string) => void;
  /** Which transport carries the call: only an SFU call can be recorded. */
  onTransport?: (transport: CallTransport) => void;
  /** Whether the room is being recorded, by anyone (LiveKit tells everyone). */
  onRecording?: (recording: boolean) => void;
  /**
   * Where LiveKit grants come from instead of the managed saas: an app that
   * holds the account itself (the Flutter app's call page asks the app, which
   * calls the saas with its own session).
   */
  livekitToken?: LivekitTokenSource;
  /**
   * How to name the meeting to the managed saas; see `nameMeeting`. Not used
   * with a `livekitToken`.
   */
  nameMeeting?: () => Promise<MeetingName>;
}

/** What a LiveKit room needs: the server's `wss://` URL and an access token. */
export interface LivekitGrant {
  url: string;
  token: string;
  /** A Cloud Server hosts the meeting: this is the only way to its call. */
  hosted?: boolean;
}

/**
 * Hands out a LiveKit grant for `room` (the sha256 of the meeting subject),
 * with `name` as the participant's name. Null: no LiveKit here. Throws
 * {@link CallRefused} when there is no call.
 */
export type LivekitTokenSource = (
  room: string,
  name: string,
) => Promise<LivekitGrant | null>;

/** The managed saas mints the token for the signed-in account. */
async function managedToken(
  nameMeeting: () => Promise<MeetingName>,
  name: string,
): Promise<LivekitGrant> {
  const res = await sendNamed(nameMeeting, meeting =>
    managedFetch('/meetings/livekit-token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...meeting, name }),
      signal: AbortSignal.timeout(
        'access' in meeting ? ACCESS_TIMEOUT_MS : TOKEN_TIMEOUT_MS,
      ),
    }),
  );

  if (!res.ok) throw new Error(`livekit-token: HTTP ${res.status}`);

  const { url, token } = (await res.json()) as LivekitGrant;

  return { url, token };
}

/** A transport joins the call and resolves to its leave function. */
type Transport = (ctx: CallContext) => Promise<() => void>;

/**
 * Peer-to-peer WebRTC mesh (Trystero): peers find each other over public Nostr
 * relays, the meeting subject doubles as the signaling password. Media never
 * touches a server.
 */
export const joinMesh: Transport = async ctx => {
  const room = joinRoom(
    { appId: APP_ID, password: ctx.subject },
    roomId(ctx.subject),
  );
  const identity = room.makeAction<string>('identity');

  identity.onMessage = (agent, { peerId }) => ctx.setPeer(peerId, { agent });

  // Handlers are assigned before any peer can finish signaling, so every
  // participant comes through onPeerJoin exactly once.
  room.onPeerJoin = peerId => {
    ctx.setPeer(peerId, {});
    room.addStream(ctx.stream, { target: peerId });

    if (ctx.agentSubject) {
      identity.send(ctx.agentSubject, { target: peerId });
    }
  };

  room.onPeerLeave = ctx.removePeer;
  room.onPeerStream = (stream, peerId) => ctx.setPeer(peerId, { stream });
  ctx.onTransport?.('mesh');

  return () => room.leave();
};

/**
 * SFU via LiveKit; the token comes from the `livekitToken` of the context
 * source, else the managed saas. Throws if unavailable.
 */
export const joinLivekit: Transport = async ctx => {
  const name = (ctx.agentSubject ?? ctx.subject).slice(0, 128);
  const grant = ctx.livekitToken
    ? await ctx.livekitToken(roomId(ctx.subject), name)
    : await managedToken(
        ctx.nameMeeting ?? (async () => ({ room: roomId(ctx.subject) })),
        name,
      );

  if (!grant) {
    throw new Error('livekit-token: none offered');
  }

  try {
    return await connect(ctx, grant);
  } catch (err) {
    throw grant.hosted ? new CallRefused('later', err) : err;
  }
};

async function connect(
  ctx: CallContext,
  { url, token }: LivekitGrant,
): Promise<() => void> {
  const { Room, RoomEvent, Track } = await import('livekit-client');
  const room = new Room();

  // The participant name carries the agent subject, like the mesh introduction.
  const sync = (p: {
    identity: string;
    name?: string;
    trackPublications: Map<
      string,
      { track?: { mediaStreamTrack: MediaStreamTrack } }
    >;
  }) => {
    const tracks = [...p.trackPublications.values()]
      .map(pub => pub.track?.mediaStreamTrack)
      .filter((t): t is MediaStreamTrack => !!t);

    ctx.setPeer(p.identity, {
      agent: p.name?.startsWith('did:') ? p.name : undefined,
      stream: tracks.length ? new MediaStream(tracks) : undefined,
    });
  };

  room
    .on(RoomEvent.ParticipantConnected, sync)
    .on(RoomEvent.TrackSubscribed, (_t, _pub, p) => sync(p))
    .on(RoomEvent.TrackUnsubscribed, (_t, _pub, p) => sync(p))
    .on(RoomEvent.ParticipantDisconnected, p => ctx.removePeer(p.identity))
    .on(RoomEvent.RecordingStatusChanged, recording =>
      ctx.onRecording?.(recording),
    );

  try {
    await room.connect(url, token);

    // Signaling can work while media cannot (UDP and TURN blocked): then
    // publishing fails. Only a published call counts as carried by LiveKit.
    for (const track of ctx.stream.getTracks()) {
      await room.localParticipant.publishTrack(track, {
        source:
          track.kind === 'audio'
            ? Track.Source.Microphone
            : Track.Source.Camera,
      });
    }
  } catch (err) {
    // Otherwise the abandoned room keeps reconnecting next to the mesh.
    void room.disconnect();
    throw err;
  }

  ctx.onTransport?.('livekit');
  ctx.onRecording?.(!!room.isRecording);
  room.remoteParticipants.forEach(sync);

  return () => {
    void room.disconnect();
  };
}

/**
 * Use the LiveKit SFU when the app or the managed saas offers one; in every
 * other case (self-hosted, not configured, 503, timeout, connect failure)
 * fall back to the peer-to-peer mesh. A meeting that a Cloud Server hosts only
 * uses LiveKit; when that fails this throws {@link CallRefused}.
 */
export async function joinCall(
  ctx: CallContext,
  transports: { livekit: Transport; mesh: Transport } = {
    livekit: joinLivekit,
    mesh: joinMesh,
  },
  managed: () => boolean = hasManagedApi,
): Promise<() => void> {
  if (ctx.livekitToken || managed()) {
    // Outside the `try`: when this fails there is no call.
    const { nameMeeting } = ctx;
    const meeting = ctx.livekitToken ? undefined : await nameMeeting?.();
    let first = meeting;

    try {
      return await transports.livekit({
        ...ctx,
        // The name we have, and a new one for every time after that.
        nameMeeting:
          nameMeeting &&
          (async () => {
            const known = first;
            first = undefined;

            return known ?? nameMeeting();
          }),
      });
    } catch (err) {
      if (err instanceof CallRefused) throw err;
      if (meeting && 'access' in meeting) throw new CallRefused('later', err);

      console.warn('LiveKit unavailable, using peer-to-peer call:', err);
    }
  }

  return transports.mesh(ctx);
}
