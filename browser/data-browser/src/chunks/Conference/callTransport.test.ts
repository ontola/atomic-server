// @wc-ignore-file
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  managedFetch: vi.fn(),
  connect: vi.fn(),
  publishTrack: vi.fn(),
  disconnect: vi.fn(),
  leave: vi.fn(),
}));

vi.mock('../../helpers/managed/api', () => ({
  managedFetch: mocks.managedFetch,
  hasManagedApi: () => true,
}));
vi.mock('livekit-client', () => ({
  Room: class {
    remoteParticipants = new Map();
    localParticipant = { publishTrack: mocks.publishTrack };
    connect = mocks.connect;
    disconnect = mocks.disconnect;
    on() {
      return this;
    }
  },
  RoomEvent: {},
  Track: { Source: { Microphone: 'mic', Camera: 'cam' } },
}));
vi.mock('trystero/nostr', () => ({
  joinRoom: () => ({
    makeAction: () => ({}),
    leave: mocks.leave,
  }),
}));

import {
  joinCall,
  joinLivekit,
  joinMesh,
  type CallContext,
} from './callTransport';
import { CallRefused } from './meetingAccess';
import type { LivekitGrant } from './callTransport';

const track = (kind: string) => ({ kind }) as MediaStreamTrack;
const ctx = (): CallContext => ({
  subject: 'did:ad:meeting',
  agentSubject: 'did:ad:agent:abc',
  stream: { getTracks: () => [track('audio'), track('video')] } as MediaStream,
  setPeer: vi.fn(),
  removePeer: vi.fn(),
});

const run = (c = ctx()) =>
  joinCall(c, { livekit: joinLivekit, mesh: joinMesh });

afterEach(() => vi.clearAllMocks());

describe('joinCall transport selection', () => {
  it('uses LiveKit when the token endpoint answers', async () => {
    mocks.managedFetch.mockResolvedValue(
      new Response(
        JSON.stringify({ url: 'wss://lk', token: 't', identity: 'i' }),
      ),
    );
    const c = { ...ctx(), onTransport: vi.fn(), onRecording: vi.fn() };
    const leave = await run(c);

    expect(c.onTransport).toHaveBeenCalledWith('livekit');
    expect(c.onRecording).toHaveBeenCalledWith(false);
    expect(mocks.connect).toHaveBeenCalledWith('wss://lk', 't');
    expect(mocks.publishTrack).toHaveBeenCalledTimes(2);
    const body = JSON.parse(mocks.managedFetch.mock.calls[0][1].body);
    expect(body.name).toBe('did:ad:agent:abc');
    expect(body.room).toMatch(/^[0-9a-f]{64}$/);

    leave();
    expect(mocks.disconnect).toHaveBeenCalled();
    expect(mocks.leave).not.toHaveBeenCalled();
  });

  it('falls back to the mesh on 503', async () => {
    mocks.managedFetch.mockResolvedValue(new Response('', { status: 503 }));
    const c = { ...ctx(), onTransport: vi.fn() };
    const leave = await run(c);

    expect(c.onTransport).toHaveBeenCalledWith('mesh');

    expect(mocks.connect).not.toHaveBeenCalled();
    leave();
    expect(mocks.leave).toHaveBeenCalled();
  });

  it('falls back to the mesh on a network error', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.managedFetch.mockRejectedValue(new TypeError('network'));
    const leave = await run();

    expect(warn).toHaveBeenCalled();
    leave();
    expect(mocks.leave).toHaveBeenCalled();
  });

  it('falls back to the mesh when connecting fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.managedFetch.mockResolvedValue(
      new Response(JSON.stringify({ url: 'wss://lk', token: 't' })),
    );
    mocks.connect.mockRejectedValueOnce(new Error('boom'));
    const leave = await run();

    leave();
    expect(mocks.leave).toHaveBeenCalled();
  });

  it('leaves the room and goes peer-to-peer when publishing fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.managedFetch.mockResolvedValue(
      new Response(JSON.stringify({ url: 'wss://lk', token: 't' })),
    );
    mocks.publishTrack.mockRejectedValueOnce(
      new Error('negotiation timed out'),
    );
    const c = { ...ctx(), onTransport: vi.fn() };
    const leave = await run(c);

    expect(mocks.disconnect).toHaveBeenCalled();
    expect(c.onTransport).not.toHaveBeenCalledWith('livekit');
    expect(c.onTransport).toHaveBeenCalledWith('mesh');
    leave();
  });

  it('skips the token call without a managed api', async () => {
    const leave = await joinCall(
      ctx(),
      { livekit: joinLivekit, mesh: joinMesh },
      () => false,
    );

    expect(mocks.managedFetch).not.toHaveBeenCalled();
    leave();
    expect(mocks.leave).toHaveBeenCalled();
  });

  it('takes the grant from a token source instead of the saas', async () => {
    const source = vi.fn().mockResolvedValue({ url: 'wss://app', token: 'a' });
    const c = { ...ctx(), onTransport: vi.fn(), livekitToken: source };
    // Even where no managed api is known: the app holds the account.
    const leave = await joinCall(
      c,
      { livekit: joinLivekit, mesh: joinMesh },
      () => false,
    );

    expect(source).toHaveBeenCalledWith(
      expect.stringMatching(/^[0-9a-f]{64}$/),
      'did:ad:agent:abc',
    );
    expect(mocks.managedFetch).not.toHaveBeenCalled();
    expect(mocks.connect).toHaveBeenCalledWith('wss://app', 'a');
    expect(c.onTransport).toHaveBeenCalledWith('livekit');
    leave();
  });

  it('goes peer-to-peer when the token source has no grant', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const c = {
      ...ctx(),
      onTransport: vi.fn(),
      livekitToken: async () => null,
    };
    const leave = await joinCall(
      c,
      { livekit: joinLivekit, mesh: joinMesh },
      () => false,
    );

    expect(mocks.connect).not.toHaveBeenCalled();
    expect(c.onTransport).toHaveBeenCalledWith('mesh');
    leave();
  });

  it('never goes peer-to-peer when the app says there is no other way', async () => {
    const c = { ...ctx(), onTransport: vi.fn() };
    const go = (livekitToken: () => Promise<LivekitGrant>) =>
      joinCall(
        { ...c, livekitToken },
        { livekit: joinLivekit, mesh: joinMesh },
      );

    await expect(
      go(async () => {
        throw new CallRefused('account');
      }),
    ).rejects.toMatchObject({ reason: 'account' });

    mocks.connect.mockRejectedValueOnce(new Error('boom'));
    await expect(
      go(async () => ({ url: 'wss://app', token: 'a', hosted: true })),
    ).rejects.toMatchObject({ reason: 'later' });
    expect(c.onTransport).not.toHaveBeenCalled();
  });

  describe('of a meeting that a Cloud Server hosts', () => {
    const access = { statement: '{}', signature: 's' };
    const hosted = () => ({
      ...ctx(),
      onTransport: vi.fn(),
      nameMeeting: vi.fn(async () => ({ access })),
    });

    const coded = (error_code: string) =>
      new Response(JSON.stringify({ error_code }), { status: 403 });

    it('asks for a new statement when this one is too old, once', async () => {
      mocks.managedFetch
        .mockReset()
        .mockResolvedValueOnce(coded('meeting_access_invalid'))
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ url: 'wss://lk', token: 't' })),
        );
      const c = hosted();
      (await run(c))();
      expect(c.nameMeeting).toHaveBeenCalledTimes(2);
      expect(c.onTransport).toHaveBeenCalledWith('livekit');

      mocks.managedFetch
        .mockReset()
        .mockImplementation(async () => coded('meeting_access_invalid'));
      await expect(run(hosted())).rejects.toMatchObject({ reason: 'later' });
      expect(mocks.managedFetch).toHaveBeenCalledTimes(2);
    });

    it('sends the statement, asked for once', async () => {
      mocks.managedFetch.mockResolvedValue(
        new Response(JSON.stringify({ url: 'wss://lk', token: 't' })),
      );
      const c = hosted();
      const leave = await run(c);

      const body = JSON.parse(mocks.managedFetch.mock.calls[0][1].body);
      expect(body).toEqual({ access, name: 'did:ad:agent:abc' });
      expect(c.nameMeeting).toHaveBeenCalledTimes(1);
      expect(c.onTransport).toHaveBeenCalledWith('livekit');
      leave();
    });

    it.each([
      ['refused', () => coded('meeting_right_required')],
      ['later', () => coded('meeting_not_hosted')],
      ['later', () => new Response('', { status: 403 })],
      ['later', () => new Response('', { status: 503 })],
      ['account', () => new Response('', { status: 401 })],
    ])('never goes peer-to-peer: %s', async (reason, answer) => {
      mocks.managedFetch.mockResolvedValue(answer());
      const c = hosted();

      await expect(run(c)).rejects.toMatchObject({ reason });
      expect(c.onTransport).not.toHaveBeenCalled();
    });

    it('nor when connecting fails, or without a statement', async () => {
      mocks.managedFetch.mockResolvedValue(
        new Response(JSON.stringify({ url: 'wss://lk', token: 't' })),
      );
      mocks.connect.mockRejectedValueOnce(new Error('boom'));
      const c = hosted();
      await expect(run(c)).rejects.toMatchObject({ reason: 'later' });

      c.nameMeeting.mockRejectedValueOnce(new CallRefused('refused'));
      await expect(run(c)).rejects.toMatchObject({ reason: 'refused' });
      expect(c.onTransport).not.toHaveBeenCalled();
    });
  });
});
