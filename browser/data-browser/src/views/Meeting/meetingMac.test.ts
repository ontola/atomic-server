import { afterEach, expect, it, vi } from 'vitest';
import {
  startMeetingCapture,
  type MeetingAudioMode,
  type MeetingChunk,
} from './meetingCapture';

type MacAudioEvent = { kind: number; samples?: number[] };
const invoke = vi.hoisted(() => vi.fn());

vi.mock('@tauri-apps/api/core', () => ({
  invoke,
  Channel: class {
    constructor(public onmessage: (event: MacAudioEvent) => void) {}
  },
}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  invoke.mockReset();
});

async function setup(mode: MeetingAudioMode) {
  vi.stubGlobal(
    'window',
    Object.assign(new EventTarget(), {
      __ATOMIC_MAC_MEETING_AUDIO__: true,
    }),
  );
  const called = Promise.withResolvers<(event: MacAudioEvent) => void>();
  const controller = new AbortController();
  const chunks: MeetingChunk[] = [];
  const onEnded = vi.fn();
  const onLevel = vi.fn();
  invoke.mockImplementation(async (command, args) => {
    if (command === 'start_meeting_audio')
      called.resolve(args.channel.onmessage);
  });
  const opening = startMeetingCapture({
    mode,
    microphoneId: '',
    signal: controller.signal,
    onChunk: chunk => chunks.push(chunk),
    onEnded,
    onLevel,
  });
  const send = await called.promise;
  expect(invoke).toHaveBeenCalledWith('start_meeting_audio', {
    id: expect.any(Number),
    mode,
    channel: expect.anything(),
  });

  return { send, opening, controller, chunks, onEnded, onLevel };
}

it('keeps one system capture running through Mac app switches', async () => {
  const { send, opening, chunks, onEnded } = await setup('system');
  send({ kind: 0 });
  const session = await opening;
  send({ kind: 2, samples: Array(2000).fill(0.25) });
  window.dispatchEvent(new Event('blur'));
  send({ kind: 1, samples: Array(2000).fill(0.5) });
  send({ kind: 2, samples: Array(2000).fill(-0.25) });
  window.dispatchEvent(new Event('focus'));
  expect(invoke).toHaveBeenCalledOnce();
  expect(onEnded).not.toHaveBeenCalled();
  const stopped = session.stop();
  send({ kind: 5 });
  await stopped;
  expect(chunks.map(c => [c.source, c.samples.length])).toEqual([
    ['microphone', 2000],
    ['shared', 4000],
  ]);
  expect(chunks[1].samples[0]).toBe(0.25);
  expect(chunks[1].samples.at(-1)).toBe(-0.25);
});

it('keeps the Mac microphone and selected app apart, including the last partial frames before Stop', async () => {
  const { send, opening, chunks } = await setup('shared');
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
  const { send, opening, chunks } = await setup('shared');
  send({ kind: 3 });
  await expect(opening).rejects.toMatchObject({ name: 'AbortError' });
  expect(invoke).toHaveBeenCalledOnce();
  expect(chunks).toHaveLength(0);
});

it('flushes only the mic when stopped from the menu bar in mic-only mode', async () => {
  const { send, opening, chunks, onEnded } = await setup('mic');
  send({ kind: 0 });
  const session = await opening;
  send({ kind: 1, samples: Array(2200).fill(0.25) });
  send({ kind: 2, samples: Array(2200).fill(0.25) });
  send({ kind: 3 });
  await session.stop();
  expect(onEnded).toHaveBeenCalledOnce();
  expect(chunks.map(c => c.source)).toEqual(['microphone']);
  expect(invoke).toHaveBeenCalledOnce();
});

it('discards late native audio on leaving the meeting', async () => {
  const { send, opening, chunks, controller } = await setup('system');
  send({ kind: 0 });
  await opening;
  send({ kind: 1, samples: Array(2000).fill(0.5) });
  controller.abort();
  send({ kind: 1, samples: Array(2000).fill(0.5) });
  send({ kind: 5 });
  expect(chunks).toHaveLength(0);
  expect(invoke).toHaveBeenCalledTimes(2);
});

it('reports actual input before any transcript, including silence, across native batches', async () => {
  const { send, opening, chunks, onLevel } = await setup('system');
  send({ kind: 0 });
  await opening;
  send({ kind: 1, samples: Array(256).fill(-0.25) });
  send({ kind: 2, samples: Array(512).fill(0) });
  send({ kind: 1, samples: Array(256).fill(0.25) });
  expect(onLevel.mock.calls).toEqual([
    ['shared', 0, expect.any(Number)],
    ['microphone', 0.25, expect.any(Number)],
  ]);
  expect(chunks).toHaveLength(0);
  send({ kind: 3 });
  send({ kind: 1, samples: Array(512).fill(1) });
  expect(onLevel).toHaveBeenCalledTimes(2);
});

it('flushes a turn when the app stops sending samples and keeps listening for the next one', async () => {
  vi.useFakeTimers();
  const { send, opening, chunks, onEnded, controller } = await setup('system');
  send({ kind: 0 });
  await opening;
  send({ kind: 2, samples: Array(2500).fill(0.2) });
  vi.advanceTimersByTime(600);
  send({ kind: 2, samples: Array(2500).fill(0.2) });
  vi.advanceTimersByTime(700);
  expect(chunks).toHaveLength(0);
  send({ kind: 1, samples: Array(3000).fill(0.1) });
  vi.advanceTimersByTime(600);
  expect(chunks.map(c => [c.source, c.samples.length])).toEqual([
    ['shared', 5000],
  ]);
  expect(onEnded).not.toHaveBeenCalled();
  send({ kind: 2, samples: Array(2000).fill(0.3) });
  controller.abort();
  vi.advanceTimersByTime(2000);
  send({ kind: 5 });
  expect(chunks).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});
