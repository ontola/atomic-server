import { afterEach, expect, it, vi } from 'vitest';
import type { Resource } from '@tomic/react';
import { voiceRequest } from '@chunks/AI/voiceTurn';
import { HOSTED_AI_USAGE_EVENT } from '@helpers/managed/ai';
import { startMeetingCapture, type MeetingAudioMode } from './meetingCapture';
import { MeetingListener, type ListeningStatus } from './meetingListener';
import { appendTranscript } from './meetingTranscript';

vi.mock('./meetingCapture', () => ({ startMeetingCapture: vi.fn() }));
vi.mock('./meetingTranscript', () => ({ appendTranscript: vi.fn() }));
vi.mock('@chunks/AI/voiceTurn', () => ({
  encodeRecording: (samples: Float32Array) => String(samples[0]),
  voiceRequest: vi.fn(),
}));

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

async function setup(
  openRouterApiKey?: string,
  mode: MeetingAudioMode = 'shared',
) {
  const usage = vi.fn();
  vi.stubGlobal('window', new EventTarget());
  window.addEventListener(HOSTED_AI_USAGE_EVENT, usage);
  const stop = vi.fn(async () => {});
  const save = vi.fn(async () => {});
  const update = vi.fn<(status: ListeningStatus) => void>();
  const onRecordingChange = vi.fn<(recording: boolean) => void>();
  const request = vi.mocked(voiceRequest);
  request.mockImplementation(async (_, data) => Response.json({ text: data }));
  vi.mocked(startMeetingCapture).mockResolvedValue({ stop });
  const listener = new MeetingListener({
    meeting: { save } as unknown as Resource,
    mode,
    microphoneId: '',
    openRouterApiKey,
    transcriptionModel: 'test-model',
    update,
    onRecordingChange,
  });
  await listener.start();
  const { onChunk, onEnded, signal } =
    vi.mocked(startMeetingCapture).mock.calls[0][0];
  const emit = (
    startMs: number,
    source: 'microphone' | 'shared' = 'microphone',
  ) => onChunk({ source, startMs, samples: new Float32Array([startMs]) });
  const phase = () => update.mock.lastCall?.[0].phase;
  const until = (expected: ListeningStatus['phase']) =>
    vi.waitFor(() => expect(phase()).toBe(expected));

  return {
    listener,
    stop,
    emit,
    signal,
    request,
    save,
    update,
    onRecordingChange,
    onEnded,
    phase,
    until,
    usage,
  };
}

it.each(['mic', 'shared', 'system'] as const)(
  'preserves the selected %s mode when starting capture',
  async mode => {
    const s = await setup(undefined, mode);
    expect(startMeetingCapture).toHaveBeenCalledWith(
      expect.objectContaining({ mode }),
    );
    expect(s.onRecordingChange.mock.calls).toEqual([[true]]);
    await s.listener.stop();
    expect(s.onRecordingChange.mock.calls).toEqual([[true], [false]]);
  },
);

it.each(['AbortError', 'NotAllowedError'])(
  'does not announce a recording when capture fails with %s',
  async name => {
    vi.mocked(startMeetingCapture).mockRejectedValueOnce(
      new DOMException('No capture', name),
    );
    const s = await setup();
    expect(s.phase()).toBe('idle');
    s.listener.cancel();
    expect(s.onRecordingChange).not.toHaveBeenCalled();
  },
);

it('announces one stop if the device disconnects and the page closes during shutdown', async () => {
  const s = await setup();
  const closed = Promise.withResolvers<void>();
  s.stop.mockReturnValueOnce(closed.promise);
  s.onEnded(new Error('Device disconnected'));
  expect(s.onRecordingChange.mock.calls).toEqual([[true], [false]]);
  s.listener.cancel();
  closed.resolve();
  await s.listener.stop();
  expect(s.onRecordingChange.mock.calls).toEqual([[true], [false]]);
});

it('serializes personal-key requests and drains the shared audio tail on stop', async () => {
  const s = await setup('my-key');
  const reply = Promise.withResolvers<Response>();
  s.request.mockReturnValueOnce(reply.promise);
  s.stop.mockImplementation(async () => s.emit(80, 'shared'));
  s.emit(10);
  const stopped = s.listener.stop();
  expect(s.phase()).toBe('finishing');
  expect(s.onRecordingChange.mock.calls).toEqual([[true], [false]]);
  expect(s.request).toHaveBeenCalledOnce();
  expect(s.request).toHaveBeenCalledWith(
    'transcribe',
    '10',
    expect.any(AbortSignal),
    'my-key',
    'test-model',
  );
  reply.resolve(Response.json({ text: ' first ' }));
  await stopped;
  await s.until('idle');
  expect(
    vi
      .mocked(appendTranscript)
      .mock.calls.map(([, source, , text]) => [source, text]),
  ).toEqual([
    ['microphone', 'first'],
    ['shared', '80'],
  ]);
  expect(s.save).toHaveBeenCalledTimes(2);
  expect(s.usage).not.toHaveBeenCalled();
});

it.each(['in flight', 'flushed on stop'])(
  'does not automatically retry a hosted request that failed while capture was closing (%s)',
  async kind => {
    const s = await setup();
    const closed = Promise.withResolvers<void>();
    s.request.mockRejectedValueOnce(new Error('Offline'));
    s.stop.mockImplementation(() => {
      if (kind === 'flushed on stop') s.emit(42);

      return closed.promise;
    });
    if (kind === 'in flight') s.emit(42);
    const stopped = s.listener.stop();
    await new Promise(resolve => setTimeout(resolve, 0));
    closed.resolve();
    await stopped;
    await s.until('retry');
    expect(s.request).toHaveBeenCalledOnce();
    expect(appendTranscript).not.toHaveBeenCalled();
    s.listener.retry();
    await s.until('idle');
    expect(s.request.mock.calls.map(([, data, , key]) => [data, key])).toEqual([
      ['42', undefined],
      ['42', undefined],
    ]);
    expect(s.usage).toHaveBeenCalledOnce();
    expect(s.onRecordingChange.mock.calls).toEqual([[true], [false]]);
  },
);

it('retries a failed save without duplicating text or paying to transcribe it again', async () => {
  const s = await setup();
  s.save.mockRejectedValueOnce(new Error('Storage unavailable'));
  s.emit(1);
  s.emit(2);
  await s.until('retry');
  expect(s.stop).toHaveBeenCalledOnce();
  expect(s.request).toHaveBeenCalledOnce();
  s.listener.retry();
  await s.until('idle');
  expect(s.save).toHaveBeenCalledTimes(3);
  expect(s.request.mock.calls.map(([, data]) => data)).toEqual(['1', '2']);
  expect(
    vi.mocked(appendTranscript).mock.calls.map(([, , , text]) => text),
  ).toEqual(['1', '2']);
});

it('aborts capture and transcription and ignores late replies and queued audio', async () => {
  const s = await setup();
  const reply = Promise.withResolvers<Response>();
  s.request.mockReturnValueOnce(reply.promise);
  s.emit(1);
  s.emit(2);
  s.listener.cancel();
  expect(s.signal.aborted).toBe(true);
  expect(s.onRecordingChange.mock.calls).toEqual([[true], [false]]);
  expect(s.request.mock.calls[0][2].aborted).toBe(true);
  reply.resolve(Response.json({ text: 'late' }));
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(s.request).toHaveBeenCalledOnce();
  expect(appendTranscript).not.toHaveBeenCalled();
  expect(s.phase()).toBe('idle');
});

it('stops capturing at the queue limit and saves the backlog in order', async () => {
  const s = await setup();
  const reply = Promise.withResolvers<Response>();
  s.request.mockReturnValueOnce(reply.promise);

  for (let i = 0; i < 10; i++) s.emit(i);

  expect(s.stop).toHaveBeenCalledOnce();
  expect(s.request).toHaveBeenCalledOnce();
  reply.resolve(Response.json({ text: '0' }));
  await s.until('idle');
  expect(s.save).toHaveBeenCalledTimes(10);
  expect(s.request.mock.calls.map(([, data]) => Number(data))).toEqual(
    Array.from({ length: 10 }, (_, index) => index),
  );
  expect(s.update.mock.lastCall?.[0]).toMatchObject({
    message: expect.stringContaining('fell behind'),
  });
});
