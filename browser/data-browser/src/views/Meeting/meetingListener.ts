import type { Resource } from '@tomic/react';
import { encodeRecording, voiceRequest } from '@chunks/AI/voiceTurn';
import { HOSTED_AI_USAGE_EVENT } from '@helpers/managed/ai';
import {
  startMeetingCapture,
  type MeetingAudioMode,
  type MeetingChunk,
} from './meetingCapture';
import { InputLevels } from './meetingLevels';
import { appendTranscript } from './meetingTranscript';

export type ListeningStatus =
  | { phase: 'requesting' }
  | {
      phase: 'listening';
      since: number;
      transcribing: boolean;
      readLevels: (now: number) => {
        microphone: ReturnType<InputLevels['read']>;
        shared?: ReturnType<InputLevels['read']>;
      };
    }
  | { phase: 'finishing' }
  | { phase: 'retry'; message: string }
  | { phase: 'idle'; message?: string };

interface Options {
  meeting: Resource;
  mode: MeetingAudioMode;
  microphoneId: string;
  openRouterApiKey?: string;
  transcriptionModel: string;
  update: (status: ListeningStatus) => void;
  onRecordingChange: (recording: boolean) => void;
}

// Serialise metered requests. If the provider falls behind, stop the devices
// and drain the backlog instead of accumulating an entire meeting in memory.
const MAX_PENDING = 10;

export class MeetingListener {
  private controller = new AbortController();
  private capture?: Awaited<ReturnType<typeof startMeetingCapture>>;
  private queue: MeetingChunk[] = [];
  private updateListening?: () => void;
  private busy = false;
  private stopping = false;
  private since = 0;
  private message?: string;
  private hasText = false;
  private needsSave = false;
  private needsRetry = false;

  public constructor(private options: Options) {}

  public async start() {
    const { mode, microphoneId, update } = this.options;
    const { signal } = this.controller;
    const inputs = {
      microphone: new InputLevels(),
      shared: mode === 'mic' ? undefined : new InputLevels(),
    };
    update({ phase: 'requesting' });

    try {
      this.capture = await startMeetingCapture({
        mode,
        microphoneId,
        signal,
        onLevel: (source, rms, at) => inputs[source]?.push(rms, at),
        onChunk: chunk => {
          if (signal.aborted) return;
          this.queue.push(chunk);
          if (this.stopping) return;
          if (this.queue.length === 1) this.updateListening?.();

          if (this.queue.length >= MAX_PENDING) {
            void this.stop(
              'Listening stopped because transcription fell behind.',
            );
          }

          void this.drain();
        },
        onEnded: error => void this.stop(error?.message),
      });
      if (signal.aborted) return;
      this.since = Date.now();
      this.options.onRecordingChange(true);
      // Only queue transitions change the transcript. The meters keep
      // reading levels independently without re-rendering the whole log.
      const readLevels = (now: number) => ({
        microphone: inputs.microphone.read(this.since, now),
        shared: inputs.shared?.read(this.since, now),
      });
      this.updateListening = () =>
        update({
          phase: 'listening',
          since: this.since,
          transcribing: this.queue.length > 0,
          readLevels,
        });
      this.updateListening();
    } catch (error) {
      if (signal.aborted) return;

      if (
        error instanceof DOMException &&
        error.name === /* @wc-ignore */ 'AbortError'
      ) {
        this.cancel();

        return;
      }

      update({
        phase: 'idle',
        message:
          error instanceof DOMException &&
          error.name === /* @wc-ignore */ 'NotAllowedError'
            ? 'Allow access to the selected audio sources to start listening.'
            : error instanceof Error
              ? error.message
              : 'Could not start listening.',
      });
    }
  }

  public cancel() {
    this.controller.abort();
    this.markStopped();
    this.queue = [];
    this.options.update({ phase: 'idle' });
  }

  // A device stop, page teardown and a pending transcription retry can
  // overlap. Only the first stop of an open capture belongs in the log.
  private markStopped() {
    if (this.stopping) return;
    this.stopping = true;
    this.updateListening = undefined;
    if (this.capture) this.options.onRecordingChange(false);
  }

  // Stop input immediately. Capture flushes both trailing utterances before
  // resolving, even if a previous transcription request is still in flight.
  public async stop(message?: string) {
    if (this.stopping) return;
    if (!this.capture) return this.cancel();
    this.markStopped();
    this.message = message;
    this.options.update({ phase: 'finishing' });
    await this.capture.stop();
    this.capture = undefined;
    await this.drain();
  }

  public retry() {
    this.needsRetry = false;
    this.options.update({ phase: 'finishing' });
    void this.drain();
  }

  private async drain() {
    const { meeting, openRouterApiKey, transcriptionModel, update } =
      this.options;
    const { signal } = this.controller;
    if (this.busy || this.needsRetry || signal.aborted) return;
    this.busy = true;

    try {
      while (this.queue.length || this.needsSave) {
        if (this.needsSave) {
          await meeting.save();
          this.needsSave = false;
          continue;
        }

        const { samples, startMs, source } = this.queue[0];
        const response = await voiceRequest(
          'transcribe',
          encodeRecording(samples),
          AbortSignal.any([signal, AbortSignal.timeout(90_000)]),
          openRouterApiKey,
          transcriptionModel,
        );
        const { text } = await response.json();
        if (signal.aborted) return;
        if (typeof text !== 'string') throw new Error('Missing transcript');

        if (text.trim()) {
          appendTranscript(meeting, source, this.since + startMs, text.trim());
          this.needsSave = true;
          this.hasText = true;
        }

        this.queue.shift();
        if (!this.queue.length) this.updateListening?.();
      }

      if (!this.capture && this.stopping && !signal.aborted) {
        update({
          phase: 'idle',
          message:
            this.message ?? (this.hasText ? undefined : 'No speech detected.'),
        });
        if (!openRouterApiKey)
          window.dispatchEvent(new Event(HOSTED_AI_USAGE_EVENT));
      }
    } catch {
      if (signal.aborted) return;
      // Preserve the unsent tail in memory. A retry is always explicit since
      // the provider may already have billed an interrupted request.
      this.needsRetry = true;
      await this.stop();

      if (!signal.aborted) {
        update({
          phase: 'retry',
          message: this.needsSave
            ? 'Could not save the transcript. Retry before leaving.'
            : 'Transcription stopped. Check your connection and AI credits. Retrying may use more credits.',
        });
      }
    } finally {
      this.busy = false;
    }
  }
}
