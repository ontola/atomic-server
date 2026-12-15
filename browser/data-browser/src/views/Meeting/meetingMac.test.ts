import { afterEach, expect, it, vi } from 'vitest';
import { startMeetingCapture, type MeetingChunk } from './meetingCapture';

type Event = { kind: number; samples?: number[] };
const invoke = vi.hoisted(() => vi.fn());

vi.mock('@tauri-apps/api/core', () => ({
  invoke,
  Channel: class {
    constructor(public onmessage: (event: Event) => void) {}
  },
}));

afterEach(() => {
  vi.unstubAllGlobals();
  invoke.mockReset();
});

async function setup(shared = true) {
  vi.stubGlobal('window', { __ATOMIC_MAC_MEETING_AUDIO__: true });
  const called = Promise.withResolvers<(event: Event) => void>();
  const controller = new AbortController();
  const chunks: MeetingChunk[] = [];
  const onEnded = vi.fn();
  invoke.mockImplementation(async (command, args) => {
    if (command === 'start_meeting_audio')
      called.resolve(args.channel.onmessage);
  });
  const opening = startMeetingCapture({
    shareAudio: shared,
    microphoneId: '',
    signal: controller.signal,
    onChunk: chunk => chunks.push(chunk),
    onEnded,
  });
  const send = await called.promise;

  return { send, opening, controller, chunks, onEnded };
}

it('keeps the Mac microphone and app apart, including the last partial frames before Stop', async () => {
  const { send, opening, chunks } = await setup();
  send({ kind: 0 });
  const session = await opening;
  send({ kind: 1, samples: Array(2000).fill(0.25) });
  send({ kind: 2, samples: Array(3200).fill(-0.25) });
  const stopped = session.stop();
  expect(invoke).toHaveBeenLastCalledWith('stop_meeting_audio', {
    id: invoke.mock.calls[0][1].id,
  });
  send({ kind: 1, samples: Array(241).fill(0.25) });
  send({ kind: 5 });
  await stopped;
  expect(chunks.map(c => [c.source, c.samples.length, c.samples[0]])).toEqual([
    ['microphone', 2241, 0.25],
    ['shared', 3200, -0.25],
  ]);
});

it('treats native picker cancellation as cancellation and does not send audio', async () => {
  const { send, opening, chunks } = await setup();
  send({ kind: 3 });
  await expect(opening).rejects.toMatchObject({ name: 'AbortError' });
  expect(chunks).toHaveLength(0);
});

it('flushes when stopped from the menu bar, without a second native Stop', async () => {
  const { send, opening, chunks, onEnded } = await setup(false);
  send({ kind: 0 });
  const session = await opening;
  send({ kind: 1, samples: Array(2200).fill(0.25) });
  send({ kind: 3 });
  await session.stop();
  expect(onEnded).toHaveBeenCalledOnce();
  expect(chunks).toHaveLength(1);
  expect(invoke).toHaveBeenCalledOnce();
});

it('discards late native audio on leaving the meeting', async () => {
  const { send, opening, chunks, controller } = await setup();
  send({ kind: 0 });
  await opening;
  send({ kind: 1, samples: Array(2000).fill(0.5) });
  controller.abort();
  send({ kind: 1, samples: Array(2000).fill(0.5) });
  send({ kind: 5 });
  expect(chunks).toHaveLength(0);
  expect(invoke).toHaveBeenCalledTimes(2);
});
