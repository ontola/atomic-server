import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  InputLevel,
  speechRms,
  startMeetingCapture,
  type MeetingChunk,
} from './meetingCapture';

class Track extends EventTarget {
  enabled = true;
  stop = vi.fn();
}

function setup() {
  const mic = new Track();
  const audio = new Track();
  const video = new Track();
  const shared = {
    getTracks: () => [audio, video],
    getAudioTracks: () => [audio],
    getVideoTracks: () => [video],
  };
  const microphone = {
    getTracks: () => [mic],
    getAudioTracks: () => [mic],
  };
  const media = {
    getDisplayMedia: vi.fn(async () => shared),
    getUserMedia: vi.fn(async () => microphone),
  };
  vi.stubGlobal('navigator', { mediaDevices: media });

  const processor = {
    connect: vi.fn(),
    disconnect: vi.fn(),
    onaudioprocess: (_event: {
      inputBuffer: Pick<AudioBuffer, 'getChannelData' | 'length'>;
    }) => {},
  };
  const close = vi.fn(async () => {});
  const resume = vi.fn(async () => {});
  const connect = vi.fn();

  vi.stubGlobal(
    'AudioContext',
    class {
      close = close;
      resume = resume;
      createMediaStreamSource = () => ({ connect });
      createChannelMerger = () => ({ connect: vi.fn() });
      createScriptProcessor = () => processor;
    },
  );

  const controller = new AbortController();
  const chunks: MeetingChunk[] = [];
  const options = {
    mode: 'shared' as const,
    microphoneId: 'desk',
    signal: controller.signal,
    onChunk: (chunk: MeetingChunk) => chunks.push(chunk),
    onEnded: vi.fn(),
  };

  function frames(count: number, local = 0, remote = 0) {
    const channels = [local, remote].map(v => new Float32Array(512).fill(v));

    for (let i = 0; i < count; i++) {
      processor.onaudioprocess({
        inputBuffer: { length: 512, getChannelData: index => channels[index] },
      });
    }
  }

  return {
    options,
    media,
    shared,
    mic,
    audio,
    video,
    chunks,
    frames,
    controller,
    close,
    resume,
    connect,
  };
}

afterEach(() => vi.unstubAllGlobals());

describe('meeting capture', () => {
  it('splits the two sources independently on a shared clock and flushes once when sharing ends', async () => {
    const s = setup();
    const capture = await startMeetingCapture(s.options);
    expect(s.video.enabled).toBe(false);
    expect(s.media.getUserMedia).toHaveBeenCalledWith({
      audio: expect.objectContaining({
        deviceId: { ideal: 'desk' },
        echoCancellation: true,
      }),
    });
    expect(s.connect.mock.calls.map(call => call[2])).toEqual([0, 1]);

    s.frames(20);
    s.frames(5, 0.25);
    s.frames(5, 0.25, 0.5);
    s.frames(25, 0, 0.5);
    expect(s.chunks).toHaveLength(1);
    expect(s.chunks[0]).toMatchObject({
      source: 'microphone',
      startMs: 20 * 32,
    });
    expect(Math.max(...s.chunks[0].samples)).toBe(0.25);
    s.video.dispatchEvent(new Event('ended'));
    await capture.stop();
    expect(s.options.onEnded).toHaveBeenCalledTimes(1);
    expect(s.chunks).toHaveLength(2);
    expect(s.chunks[1]).toMatchObject({ source: 'shared', startMs: 25 * 32 });
    expect(Math.max(...s.chunks[1].samples)).toBe(0.5);
    expect(s.close).toHaveBeenCalledTimes(1);
    for (const track of [s.mic, s.audio, s.video])
      expect(track.stop).toHaveBeenCalledTimes(1);
  });

  it('skips quiet frames and clicks and bounds uninterrupted speech to 20 seconds', async () => {
    const s = setup();
    const capture = await startMeetingCapture({
      ...s.options,
      mode: 'mic',
    });
    expect(s.media.getDisplayMedia).not.toHaveBeenCalled();
    s.frames(700, 0.0001);
    s.frames(1, 0.5);
    s.frames(25);
    expect(s.chunks).toHaveLength(0);
    s.frames(625 + 12, 0.1);
    expect(s.chunks[0].samples.length).toBe(20 * 16000);
    await capture.stop();
    expect(s.chunks[1].samples.length).toBe(12 * 512);
    expect(s.options.onEnded).not.toHaveBeenCalled();
  });

  it('does not fall back to another source if browser sharing is unavailable', async () => {
    const s = setup();
    vi.stubGlobal('navigator', {
      mediaDevices: { getUserMedia: s.media.getUserMedia },
    });
    await expect(startMeetingCapture(s.options)).rejects.toThrow(
      'cannot share audio',
    );
    expect(s.media.getUserMedia).not.toHaveBeenCalled();
  });

  it('rejects a video-only share instead of silently capturing just the microphone', async () => {
    const s = setup();
    s.shared.getAudioTracks = () => [];
    await expect(startMeetingCapture(s.options)).rejects.toThrow(
      'audio sharing',
    );
    expect(s.video.stop).toHaveBeenCalled();
    expect(s.media.getUserMedia).not.toHaveBeenCalled();
  });

  it('releases the share even when microphone permission is denied', async () => {
    const s = setup();
    s.media.getUserMedia.mockRejectedValue(new Error('Denied'));
    await expect(startMeetingCapture(s.options)).rejects.toThrow('Denied');
    expect(s.video.stop).toHaveBeenCalled();
    expect(s.audio.stop).toHaveBeenCalled();
  });

  it('cancels while a prompt is open and releases a late permission grant', async () => {
    const s = setup();
    const pending = startMeetingCapture(s.options);
    await Promise.resolve();
    expect(s.media.getUserMedia).toHaveBeenCalled();
    s.controller.abort();
    expect(s.video.stop).toHaveBeenCalled();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(s.mic.stop).toHaveBeenCalled();
  });

  it('releases both streams and the graph on setup failure', async () => {
    const s = setup();
    s.resume.mockRejectedValue(new Error('Blocked'));
    await expect(startMeetingCapture(s.options)).rejects.toThrow('Blocked');
    expect(s.video.stop).toHaveBeenCalled();
    expect(s.mic.stop).toHaveBeenCalled();
    expect(s.close).toHaveBeenCalled();
  });

  it('discards unsent audio when cancelled', async () => {
    const s = setup();
    const capture = await startMeetingCapture(s.options);
    s.frames(50, 0.25, 0.5);
    s.controller.abort();
    await capture.stop();
    expect(s.chunks).toHaveLength(0);
    expect(s.options.onEnded).not.toHaveBeenCalled();
    expect(s.mic.stop).toHaveBeenCalled();
    expect(s.video.stop).toHaveBeenCalled();
  });
});

it('keeps quiet input distinct from silence and missing frames, and clears the hint on recovery', () => {
  const mic = new InputLevel();
  expect(mic.read(0, 4900).stalled).toBe(false);
  expect(mic.read(0, 5000).stalled).toBe(true);
  mic.push(0, 5100);
  expect(mic.read(0, 5100)).toMatchObject({
    stalled: false,
    silent: true,
    level: 0,
  });
  mic.push(speechRms / 2, 5200);
  expect(mic.read(0, 5200)).toMatchObject({ silent: false, low: true });
  expect(mic.read(0, 5200).level).toBeGreaterThan(0);
  mic.push(0.1, 5300);
  expect(mic.read(0, 5300).low).toBe(false);
  // A quieter frame within the same tick keeps the louder level.
  mic.push(0.001, 5332);
  expect(mic.read(0, 5332).level).toBeGreaterThan(70);
  expect(mic.read(0, 10400)).toMatchObject({ stalled: true, level: 0 });
});
