import { speechRms } from './meetingLevels';

export type MeetingAudioMode = 'mic' | 'shared' | 'system';
export type MeetingSource = 'microphone' | 'shared';

export interface MeetingChunk {
  source: MeetingSource;
  startMs: number;
  samples: Float32Array;
}

interface Options {
  mode: MeetingAudioMode;
  microphoneId: string;
  signal: AbortSignal;
  onChunk: (chunk: MeetingChunk) => void;
  onLevel?: (source: MeetingSource, rms: number, at: number) => void;
  onEnded: (error?: Error) => void;
}

const rate = 16000;
const frameSize = 512; // 32 ms
const preRoll = frameSize * 6;
const maxSamples = rate * 20;

/** Split each input on its own pauses, skipping silence between turns. */
class SpeechBuffer {
  private samples = new Float32Array(maxSamples);
  private length = 0;
  private speech = 0;
  private quiet = 0;
  private startMs = 0;

  constructor(
    private source: MeetingSource,
    private send: Options['onChunk'],
    private onLevel?: Options['onLevel'],
  ) {}

  push(frame: Float32Array, elapsedMs: number, at = Date.now()) {
    this.samples.set(frame, this.length);
    this.length += frame.length;
    const power = frame.reduce((sum, value) => sum + value * value, 0);
    const rms = Math.sqrt(power / frame.length);
    this.onLevel?.(this.source, rms, at);

    if (rms > speechRms) {
      if (!this.speech) this.startMs = elapsedMs;
      this.speech += frame.length;
      this.quiet = 0;
    } else if (!this.speech) {
      // Retain a little audio before the first loud syllable.
      if (this.length > preRoll) {
        this.samples.copyWithin(0, this.length - preRoll, this.length);
        this.length = preRoll;
      }

      return;
    } else {
      this.quiet += frame.length;
    }

    // After 12 s prefer even a brief pause to cutting off a word at the cap.
    const pause = this.length >= 12 * rate ? 8 : 25;
    if (this.length >= maxSamples || this.quiet >= pause * frameSize)
      this.flush();
  }

  flush() {
    // Drop isolated clicks and trim trailing silence before sending.
    const end = this.length - Math.max(0, this.quiet - preRoll);
    const speech = this.speech;
    this.length = this.speech = this.quiet = 0;

    if (speech >= 3 * frameSize) {
      this.send({
        source: this.source,
        startMs: this.startMs,
        samples: this.samples.slice(0, end),
      });
    }
  }
}

export async function startMeetingCapture(
  options: Options,
): Promise<{ stop: () => Promise<void> }> {
  const { mode, microphoneId, signal, onChunk, onEnded } = options;
  signal.throwIfAborted();
  if (hasMacRecorder()) return startMacCapture(options);
  const errors = {
    unavailable: 'Listening needs microphone access in a secure browser.',
    unsupported: 'This browser cannot share audio. Choose microphone only.',
    interrupted: 'Audio sharing ended before listening could start.',
    noSharedAudio: 'Select a tab or screen with audio sharing turned on.',
    noMicrophone: 'Microphone unavailable.',
  };
  const media = navigator.mediaDevices;
  if (!media?.getUserMedia || !globalThis.AudioContext)
    throw new Error(errors.unavailable);
  if (mode === 'system' || (mode === 'shared' && !media.getDisplayMedia))
    throw new Error(errors.unsupported);

  const tracks: MediaStreamTrack[] = [];
  const buffers = [new SpeechBuffer('microphone', onChunk, options.onLevel)];
  let context: AudioContext | undefined;
  let processor: ScriptProcessorNode | undefined;
  let closing: Promise<void> | undefined;

  function stop() {
    if (closing) return closing;
    signal.removeEventListener('abort', stop);

    for (const track of tracks) {
      track.removeEventListener('ended', ended);
      track.stop();
    }

    if (processor) {
      processor.onaudioprocess = null;
      processor.disconnect();
    }

    closing = context?.close() ?? Promise.resolve();
    if (!signal.aborted) buffers.forEach(buffer => buffer.flush());

    return closing;
  }

  function ended() {
    void stop();
    if (processor) onEnded();
  }

  function checkActive() {
    signal.throwIfAborted();
    if (closing || tracks.some(track => track.readyState === 'ended'))
      throw new Error(errors.interrupted);
  }

  function watch(stream: MediaStream) {
    // A permission prompt can resolve after cancellation or the other input ending.
    for (const track of stream.getTracks()) {
      if (closing) track.stop();
      else {
        tracks.push(track);
        track.addEventListener('ended', ended);
      }
    }

    checkActive();
  }

  signal.addEventListener('abort', stop);

  try {
    let shared: MediaStream | undefined;

    if (mode === 'shared') {
      // The chooser requires both a user gesture and video. Only audio enters
      // the graph. Keep the disabled video track for the browser's Stop button.
      const displayOptions = {
        video: { frameRate: 1 },
        audio: true,
        systemAudio: 'include',
        windowAudio: 'window',
      };
      shared = await media.getDisplayMedia(displayOptions);
      watch(shared);
      shared.getVideoTracks().forEach(track => {
        track.enabled = false;
      });
      if (!shared.getAudioTracks().length)
        throw new Error(errors.noSharedAudio);
      buffers.push(new SpeechBuffer('shared', onChunk, options.onLevel));
    }

    const mic = await media.getUserMedia({
      audio: {
        // For a conversation around a phone, keep voices farther from the mic.
        echoCancellation: mode === 'shared',
        noiseSuppression: mode === 'shared',
        autoGainControl: true,
        ...(microphoneId && { deviceId: { ideal: microphoneId } }),
      },
    });
    watch(mic);
    if (!mic.getAudioTracks().length) throw new Error(errors.noMicrophone);

    context = new AudioContext({ sampleRate: rate });
    await context.resume();
    checkActive();

    // A single clock for both mono inputs. The production nonce-only script-src
    // blocks AudioWorklet.addModule, so process PCM in the page instead.
    const merger = context.createChannelMerger(buffers.length);
    context.createMediaStreamSource(mic).connect(merger, 0, 0);
    if (shared) context.createMediaStreamSource(shared).connect(merger, 0, 1);
    processor = context.createScriptProcessor(frameSize, buffers.length, 1);
    let elapsedMs = 0;

    processor.onaudioprocess = ({ inputBuffer }) => {
      buffers.forEach((buffer, i) => {
        buffer.push(inputBuffer.getChannelData(i), elapsedMs);
      });
      elapsedMs += (inputBuffer.length * 1000) / rate;
    };

    merger.connect(processor);
    // Keep the graph running. The output buffer stays silent.
    processor.connect(context.destination);

    return { stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

declare global {
  interface Window {
    __ATOMIC_MAC_MEETING_AUDIO__?: boolean;
  }
}

export function hasMacRecorder() {
  return typeof window !== 'undefined' && !!window.__ATOMIC_MAC_MEETING_AUDIO__;
}

interface MacAudioEvent {
  // The recorder's callback ABI in desktop/src/MeetingAudio.swift.
  kind: 0 | 1 | 2 | 3 | 4 | 5;
  samples?: number[];
}

// macOS delivers variable-size batches. Keep a partial frame across messages
// so silence detection and the hard time limit are identical to the web.
function macInput(source: MeetingSource, options: Options) {
  const speech = new SpeechBuffer(source, options.onChunk, options.onLevel);
  const frame = new Float32Array(frameSize);
  let length = 0;
  let frameStart = 0;
  let receivedAt = 0;
  let gap: ReturnType<typeof setTimeout> | undefined;

  function flush() {
    clearTimeout(gap);

    if (!options.signal.aborted) {
      if (length)
        speech.push(frame.subarray(0, length), frameStart, receivedAt);
      speech.flush();
    }

    length = 0;
  }

  return {
    add(samples: number[], now: number) {
      receivedAt = Date.now();

      for (let i = 0; i < samples.length; i++) {
        if (!length)
          frameStart = Math.max(0, now - ((samples.length - i) * 1000) / rate);
        frame[length++] = samples[i];

        if (length === frameSize) {
          length = 0;
          const ageMs = ((samples.length - i - 1) * 1000) / rate;
          speech.push(frame, frameStart, receivedAt - ageMs);
        }
      }

      // ScreenCaptureKit may stop delivering samples instead of sending
      // silence when an app goes quiet. Finish its turn, not the recording.
      clearTimeout(gap);
      gap = setTimeout(flush, 1200);
    },
    finish: flush,
  };
}

async function startMacCapture(options: Options) {
  const { signal, mode, onEnded } = options;
  const { Channel, invoke } = await import('@tauri-apps/api/core');
  signal.throwIfAborted();
  const id = crypto.getRandomValues(new Uint32Array(1))[0] || 1;
  const opened = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const mic = macInput('microphone', options);
  const output = mode === 'mic' ? undefined : macInput('shared', options);
  let since: number | undefined;
  let stopping = false;
  let finished = false;
  const failure =
    'Could not capture audio. Check microphone and screen recording permissions on macOS 15 or later.';

  function finish(error?: Error) {
    if (finished) return;
    finished = true;
    signal.removeEventListener('abort', stop);

    if (since === undefined) {
      opened.reject(
        error ?? new DOMException('Cancelled', /* @wc-ignore */ 'AbortError'),
      );
    } else {
      mic.finish();
      output?.finish();
      if (!stopping && !signal.aborted) onEnded(error);
    }

    closed.resolve();
  }

  function stop() {
    if (!stopping && !finished) {
      stopping = true;
      void invoke('stop_meeting_audio', { id }).catch(() =>
        finish(new Error(failure)),
      );
    }

    return closed.promise;
  }

  const channel = new Channel<MacAudioEvent>(({ kind, samples }) => {
    if (finished) return;

    if (kind === 0) {
      since = performance.now();
      opened.resolve();
    } else if (kind === 1 || kind === 2) {
      if (!signal.aborted && since !== undefined && samples?.length)
        (kind === 1 ? mic : output)?.add(samples, performance.now() - since);
    } else {
      finish(kind === 4 ? new Error(failure) : undefined);
    }
  });

  signal.addEventListener('abort', stop, { once: true });
  void invoke('start_meeting_audio', { id, mode, channel }).catch(() =>
    finish(new Error(failure)),
  );
  await opened.promise;

  return { stop };
}
