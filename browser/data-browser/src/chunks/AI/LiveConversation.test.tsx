// @vitest-environment jsdom
// @wc-ignore-file
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ThemeProvider, type DefaultTheme } from 'styled-components';
import type { ComponentProps } from 'react';
import { LiveConversation } from './LiveConversation';
import type { AtomicUIMessage } from './types';

vi.mock('./voiceTurn', () => ({
  recordingWav: async () => new Blob(['wav']),
  voiceRequest: async () => ({
    json: async () => ({ text: 'And add a chess clock' }),
    blob: async () => new Blob(['audio']),
  }),
}));

vi.mock('./voiceFeedback', () => ({
  observeVolume: () => () => undefined,
  observeWords: () => () => undefined,
}));

class Recorder {
  public state = 'inactive';
  public mimeType = 'audio/webm';
  public ondataavailable?: (event: { data: Blob }) => void;
  public onstop?: () => void;

  public start() {
    this.state = 'recording';
  }

  public stop() {
    this.state = 'inactive';
    this.ondataavailable?.({ data: new Blob(['recording']) });
    this.onstop?.();
  }
}

beforeEach(() => {
  vi.stubGlobal('MediaRecorder', Recorder);
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: async () => ({ getTracks: () => [] }) },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const reply: AtomicUIMessage = {
  id: 'reply',
  role: 'assistant',
  parts: [{ type: 'text', text: 'Your chess app is ready' }],
};

function setup() {
  const delegate = vi.fn(() => new Promise<string>(() => undefined));
  const onTranscript = vi.fn();

  const element = (overrides: {
    isBusy: () => boolean;
    messages: AtomicUIMessage[];
  }) => {
    const props: ComponentProps<typeof LiveConversation> = {
      apiKey: 'key',
      transcriptionModel: 'openai/whisper-1',
      onConfigure: vi.fn(),
      delegate,
      onTranscript,
      takeContext: () => [],
      onActive: vi.fn(),
      ...overrides,
    };

    return (
      <ThemeProvider theme={{ colors: {} } as DefaultTheme}>
        <LiveConversation {...props} />
      </ThemeProvider>
    );
  };

  const view = render(element({ isBusy: () => true, messages: [] }));

  const record = async () => {
    fireEvent.click(view.getByRole('button', { name: 'Start voice message' }));
    fireEvent.click(
      await view.findByRole('button', { name: 'Send recording' }),
    );
    await view.findByText('And add a chess clock');
  };

  const update = (busy: boolean, messages: AtomicUIMessage[]) =>
    act(async () => view.rerender(element({ isBusy: () => busy, messages })));

  const finishReply = () => update(false, [reply]);

  return { view, delegate, onTranscript, record, update, finishReply };
}

it('records during a reply and answers once that reply is finished', async () => {
  const { delegate, onTranscript, record, finishReply } = setup();
  await record();
  expect(onTranscript).not.toHaveBeenCalled();

  await finishReply();
  expect(onTranscript).toHaveBeenCalledOnce();
  const [history] = delegate.mock.calls[0] as unknown as [AtomicUIMessage[]];
  // The finished reply is part of what the next answer builds on.
  expect(history.map(m => m.role)).toEqual(['assistant', 'user']);
});

it('sends nothing when the waiting message is cancelled', async () => {
  const { view, onTranscript, record, finishReply } = setup();
  await record();
  fireEvent.click(view.getByRole('button', { name: 'Stop voice message' }));

  await finishReply();
  expect(onTranscript).not.toHaveBeenCalled();
});

it('waits until a chat that compacts itself after the reply is done', async () => {
  const { delegate, onTranscript, record, update } = setup();
  const summary: AtomicUIMessage = {
    id: 'summary',
    role: 'user',
    metadata: { isSummary: true },
    parts: [{ type: 'text', text: 'We built a chess app' }],
  };
  await record();

  // The reply is in the chat, but compacting has started.
  await update(true, [reply]);
  expect(onTranscript).not.toHaveBeenCalled();

  await update(false, [summary]);
  expect(onTranscript).toHaveBeenCalledOnce();
  const [history] = delegate.mock.calls[0] as unknown as [AtomicUIMessage[]];
  expect(history.map(m => m.id)).toEqual(['summary', expect.any(String)]);
});
