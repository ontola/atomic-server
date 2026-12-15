import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  core,
  sameAgent,
  useResources,
  useCanWrite,
  useCurrentAgent,
  useLoroDoc,
  type Resource,
} from '@tomic/react';
import { FaMicrophone, FaStop, FaAlignLeft, FaCopy } from 'react-icons/fa6';
import { styled } from 'styled-components';
import toast from 'react-hot-toast';
import { Button } from '@tomic/ui/components/Button';
import { Checkbox } from '@tomic/ui/components/forms/Checkbox';
import { Row, Column } from '@tomic/ui/components/Row';
import { AtomicLink } from '@tomic/resource-ui/components/AtomicLink';
import { SimpleErrorBlock } from '@components/ErrorLook';
import { SegmentedControl } from '@components/SegmentedControl';
import { ChatMessagesContainer } from '@components/ChatMessagesContainer';
import { MicrophoneSelect } from '@components/AI/MicrophoneSelect';
import { useFollow } from '@components/Presence/FollowContext';
import { useAISettings } from '@components/AI/AISettingsContext';
import { onManagedLogout } from '@helpers/managed/session';
import { useLocalStorage } from '../../hooks/useLocalStorage';
import { hasMacRecorder, type MeetingAudioMode } from './meetingCapture';
import { MeetingListener, type ListeningStatus } from './meetingListener';
import { isEmbedded } from '@helpers/embedMode';
import { hasActionsHost, listenOnHost } from '../../embed/hostActions';
import { useMeetingWakeLock } from './useMeetingWakeLock';
import { appendTranscript, useTranscript } from './meetingTranscript';
import { MeetingMeters } from './MeetingMeters';
import { MinutesDraft } from './MinutesDraft';

type Panel = 'setup' | 'log' | undefined;

export function MeetingAudio({
  meeting,
  ended,
  children,
}: {
  children: ReactNode;
  meeting: Resource;
  ended: boolean;
}) {
  const settings = useAISettings();
  const { recordingEvents } = useFollow();
  const canWrite = useCanWrite(meeting);
  const [agent] = useCurrentAgent();
  const lines = useTranscript(meeting, useLoroDoc(meeting));
  const [panel, setPanel] = useState<Panel>();
  // Collapsing the transcript keeps edits to an unconfirmed draft.
  const [draft, setDraft] = useState<string>();
  const [status, setStatus] = useState<ListeningStatus>({ phase: 'idle' });
  const listener = useRef<MeetingListener | null>(null);
  const nativeTask = useRef<AbortController | null>(null);
  const native = isEmbedded() && hasActionsHost();
  const [nativeOpen, setNativeOpen] = useState(false);
  const active = nativeOpen || status.phase !== 'idle';
  const canListen =
    canWrite &&
    (isEmbedded() ? native : settings.enableAISetting && settings.voiceEnabled);
  const [input, setInput] = useState<MeetingAudioMode>('mic');

  useMeetingWakeLock(status.phase === 'listening' && input === 'mic');

  useEffect(() => {
    const cancel = () => {
      nativeTask.current?.abort();
      listener.current?.cancel();
    };

    const unsubscribe = onManagedLogout(() => {
      cancel();
      setDraft(undefined);
    });

    return () => {
      unsubscribe();
      cancel();
    };
  }, [agent?.subject, canListen, settings.enableAI, settings.openRouterApiKey]);

  useEffect(() => {
    if (ended) {
      nativeTask.current?.abort();
      void listener.current?.stop();
    }
  }, [ended]);

  useEffect(() => {
    if (!active) return;

    const warn = (event: BeforeUnloadEvent) => event.preventDefault();

    const cancel = () => {
      nativeTask.current?.abort();
      listener.current?.cancel();
    };

    window.addEventListener('beforeunload', warn);
    window.addEventListener('pagehide', cancel);

    return () => {
      window.removeEventListener('beforeunload', warn);
      window.removeEventListener('pagehide', cancel);
    };
  }, [active]);

  async function startNative() {
    if (nativeTask.current) return;
    const controller = new AbortController();
    nativeTask.current = controller;
    setNativeOpen(true);
    setStatus({ phase: 'idle' });

    let pending = Promise.resolve();
    let failed = false;
    let received = false;

    try {
      const stopped = await listenOnHost(
        meeting.subject,
        controller.signal,
        (text, at) => {
          received = true;
          setPanel('log');
          pending = pending
            .then(async () => {
              appendTranscript(meeting, 'microphone', at, text);
              await meeting.save();
            })
            .catch(() => {
              failed = true;
              controller.abort();
            });
        },
        recordingEvents(meeting.subject, () => controller.abort()),
      );
      await pending;
      if (stopped && !received)
        setStatus({ phase: 'idle', message: 'No speech detected.' });
      if (failed)
        setStatus({
          phase: 'idle',
          message: 'Could not save the transcript. Copy it before leaving.',
        });
    } catch {
      setStatus({ phase: 'idle', message: 'Could not start listening.' });
    }

    nativeTask.current = null;
    setNativeOpen(false);
  }

  function start(mode: MeetingAudioMode) {
    if (listener.current) return;
    setInput(mode);
    const session = new MeetingListener({
      meeting,
      mode,
      onRecordingChange: recordingEvents(
        meeting.subject,
        () => void session.stop(),
      ),
      microphoneId: settings.microphoneId,
      openRouterApiKey: settings.openRouterApiKey,
      transcriptionModel: settings.transcriptionModel,
      update: next => {
        if (next.phase === 'idle') listener.current = null;
        if (next.phase === 'listening')
          setPanel(current => (current === 'setup' ? 'log' : current));
        setStatus(next);
      },
    });
    listener.current = session;
    void session.start();
  }

  const logOpen = panel === 'log';
  const hasText = lines.length > 0;
  const live = status.phase === 'listening' || status.phase === 'finishing';
  const showTranscript = hasText || live;
  const viewer = agent?.subject;
  const recorders = useMemo(() => {
    const authors = new Set<string>();

    if (logOpen) {
      for (const { recorder } of lines) {
        if (recorder && !(viewer && sameAgent(recorder, viewer)))
          authors.add(recorder);
      }
    }

    return [...authors];
  }, [logOpen, lines, viewer]);
  const profiles = useResources(recorders);
  const rows = (logOpen ? lines : []).map(line => {
    const { recorder } = line;
    const name = recorder && profiles.get(recorder)?.get(core.properties.name);
    const label =
      line.source === 'shared'
        ? 'Others'
        : recorder && viewer && sameAgent(recorder, viewer)
          ? 'You'
          : typeof name === 'string' && name.trim()
            ? name.trim()
            : 'Someone';

    return { ...line, label };
  });

  // Keep the text sent to the minutes model independent of who is viewing
  // it. Recording on a shared microphone does not identify individual voices.
  const transcript = (mode: 'copy' | 'minutes') =>
    rows
      .map(
        line =>
          `[${time(line.at)}] ${mode === 'copy' ? line.label : line.source}: ${line.text}`,
      )
      .join('\n');

  return (
    <AudioSection gap='0.8rem'>
      <MeetingActions center gap='0.5rem'>
        {!active && canListen && !ended && (
          <Button
            subtle
            aria-expanded={native ? undefined : panel === 'setup'}
            onClick={() => {
              if (native) return void startNative();
              setPanel(panel === 'setup' ? undefined : 'setup');
              setStatus({ phase: 'idle' });
            }}
          >
            <FaMicrophone /> <span>Listen</span>
          </Button>
        )}
        {status.phase === 'requesting' && (
          <Button subtle onClick={() => listener.current?.cancel()}>
            Cancel
          </Button>
        )}
        {status.phase === 'listening' && (
          <Button alert onClick={() => void listener.current?.stop()}>
            <FaStop /> <span>Stop listening</span>
          </Button>
        )}
        {status.phase === 'retry' && (
          <Button onClick={() => listener.current?.retry()}>Retry</Button>
        )}
        {(status.phase === 'retry' || status.phase === 'finishing') && (
          <Button subtle onClick={() => listener.current?.cancel()}>
            Discard pending audio
          </Button>
        )}
        {showTranscript && (
          <Button
            subtle
            aria-expanded={logOpen}
            onClick={() => setPanel(logOpen ? undefined : 'log')}
          >
            <FaAlignLeft /> <span>Transcript</span>
          </Button>
        )}
        <Spacer />
        {children}
      </MeetingActions>
      {status.phase === 'listening' && (
        <MeetingMeters status={status} mode={input} />
      )}
      {(status.phase === 'idle' || status.phase === 'retry') &&
        status.message && (
          <SimpleErrorBlock role='alert'>{status.message}</SimpleErrorBlock>
        )}
      {panel === 'setup' && canListen && !ended && !active && (
        <ListeningSetup start={start} close={() => setPanel(undefined)} />
      )}
      {logOpen && showTranscript && (
        <PanelBody gap='0.9rem'>
          <Log role='log' aria-label='Meeting transcript'>
            <ChatMessagesContainer enableAutoScroll={active} fullView>
              {rows.map(line => (
                <Column key={line.key} gap='0.2rem'>
                  <Row center gap='0.6rem'>
                    <Source $shared={line.source === 'shared'}>
                      {line.label}
                    </Source>
                    <Hint as='time'>{time(line.at)}</Hint>
                  </Row>
                  <span>{line.text}</span>
                </Column>
              ))}
              {live && (
                <Progress>
                  {status.phase === 'finishing'
                    ? 'Finishing transcript…'
                    : status.transcribing
                      ? 'Transcribing…'
                      : !hasText
                        ? 'Text appears after a pause. Keep this page open.'
                        : null}
                </Progress>
              )}
            </ChatMessagesContainer>
          </Log>
          {hasText && (
            <Row center wrapItems justify='space-between'>
              <Button
                ghost
                onClick={() =>
                  void navigator.clipboard
                    .writeText(transcript('copy'))
                    .then(() => toast.success('Transcript copied.'))
                    .catch(() => toast.error('Could not copy the transcript.'))
                }
              >
                <FaCopy /> Copy transcript
              </Button>
              <Hint>Visible to everyone who can read this meeting.</Hint>
            </Row>
          )}
          {!active && canWrite && (native || settings.enableAI) && (
            <MinutesDraft
              subject={meeting.subject}
              transcript={transcript('minutes')}
              draft={draft}
              setDraft={setDraft}
              onAdded={() => {
                setDraft(undefined);
                setPanel(undefined);
              }}
            />
          )}
        </PanelBody>
      )}
    </AudioSection>
  );
}

function ListeningSetup({
  start,
  close,
}: {
  start: (mode: MeetingAudioMode) => void;
  close: () => void;
}) {
  const { enableAI, openRouterApiKey, hostedAI } = useAISettings();
  const [acknowledged, setAcknowledged] = useLocalStorage(
    'atomic.meeting.recordingResponsibilityAcknowledged',
    false,
  );
  const [checked, setChecked] = useState(false);
  const needsAcknowledgment = acknowledged !== true;
  const mac = hasMacRecorder();
  const supportsSharing = mac || !!navigator.mediaDevices?.getDisplayMedia;
  const [mode, setMode] = useState<MeetingAudioMode>(
    mac
      ? 'system'
      : supportsSharing && !window.matchMedia('(pointer: coarse)').matches
        ? 'shared'
        : 'mic',
  );

  if (!enableAI || (!openRouterApiKey && !hostedAI?.enabled)) {
    return (
      <PanelBody>
        <span>
          Sign in with Atomic credits or add an OpenRouter key to transcribe
          audio.
        </span>
        <AtomicLink path='/app/settings?q=ai'>AI settings</AtomicLink>
      </PanelBody>
    );
  }

  const outOfCredits = !openRouterApiKey && !hostedAI?.remaining_micros;

  return (
    <PanelBody gap='0.9rem'>
      {supportsSharing && (
        <SegmentedControl
          aria-label='Audio sources'
          options={
            mac
              ? [
                  { value: 'system', label: 'Mic + all apps' },
                  { value: 'shared', label: 'Mic + one app' },
                  { value: 'mic', label: 'Microphone only' },
                ]
              : [
                  { value: 'shared', label: 'Microphone + shared audio' },
                  { value: 'mic', label: 'Microphone only' },
                ]
          }
          value={mode}
          onChange={setMode}
        />
      )}
      {!mac && (
        <Row center wrapItems gap='0.6rem'>
          <label htmlFor='meeting-mic'>Microphone</label>
          <MicrophoneSelect id='meeting-mic' />
        </Row>
      )}
      {mac && mode === 'system' && (
        <p>
          You can switch apps while listening. Audio from other calls and
          notifications can also be transcribed. Use headphones to avoid echoes.
        </p>
      )}
      {mac && mode === 'shared' && (
        <p>
          Choose the app playing the meeting. All sound from that app can be
          included. Use headphones to avoid echoes. Atomic ignores video.
        </p>
      )}
      {mac && (
        <Hint>
          Atomic uses your Mac’s default microphone. Keep this meeting open.
        </Hint>
      )}
      {!mac && mode === 'shared' && (
        <p>
          Choose your Google Meet tab or a window or screen with audio sharing
          turned on. Use headphones to avoid echoes. Atomic ignores video.
        </p>
      )}
      {!mac && mode === 'mic' && (
        <p>
          Place your phone near the middle of the table. Keep this page open and
          the screen on.
        </p>
      )}
      <Hint>
        {openRouterApiKey
          ? 'Audio goes to OpenRouter for transcription using your key.'
          : 'Audio goes to Whisper via OpenRouter using Atomic credits.'}{' '}
        Atomic saves only the transcript. Everyone who can read this meeting can
        see it. Leaving the page stops listening and discards pending audio.
      </Hint>
      {needsAcknowledgment && (
        <Checkbox.Label>
          <Checkbox checked={checked} onChange={setChecked} />
          I understand that I’m responsible for getting permission to record and
          transcribe each meeting.
        </Checkbox.Label>
      )}
      {outOfCredits && (
        <SimpleErrorBlock role='alert'>Not enough credits.</SimpleErrorBlock>
      )}
      <Row center wrapItems>
        <Button
          disabled={(needsAcknowledgment && !checked) || outOfCredits}
          onClick={() => {
            if (needsAcknowledgment) setAcknowledged(true);
            start(mode);
          }}
        >
          {mac
            ? mode === 'shared'
              ? 'Choose app'
              : 'Continue'
            : 'Start listening'}
        </Button>
        <Button ghost onClick={close}>
          Cancel
        </Button>
      </Row>
    </PanelBody>
  );
}

const timestamp = new Intl.DateTimeFormat(undefined, { timeStyle: 'medium' });
const time = (at: number) => timestamp.format(at);

const AudioSection = styled(Column)`
  font-size: 0.94rem;
  min-width: 0;
  overflow-wrap: anywhere;
  @media (pointer: coarse) {
    button,
    select {
      min-height: 2.75rem;
    }
  }
  @media print {
    display: none;
  }
`;

const MeetingActions = styled(Row)`
  padding-bottom: 0.9rem;
  border-bottom: 1px solid ${p => p.theme.colors.bg2};

  > button {
    min-height: 2.4rem;
    padding-inline: 0.85rem;
    line-height: 1.15;
  }

  > button[aria-expanded='true'] {
    color: ${p => p.theme.colors.mainSelectedFg};
    border-color: currentColor;
    background: ${p => p.theme.colors.mainSelectedBg};
  }

  @container (max-width: 39rem) {
    > button {
      min-height: 2.75rem;
      padding-inline: 0.6rem;
    }
    > button:has(> svg) {
      min-width: 2.75rem;
      flex-shrink: 0;
    }
    /* Leave names available to assistive technology on narrow screens. */
    > button > svg + span {
      position: absolute;
      width: 1px;
      height: 1px;
      clip-path: inset(50%);
      overflow: hidden;
      white-space: nowrap;
    }
  }
`;

const Spacer = styled.div`
  flex: 1;
`;

const PanelBody = styled(Column)`
  padding: clamp(0.75rem, 3cqw, 1.25rem);
  border-radius: ${p => p.theme.radius};
  background: ${p => p.theme.colors.bg1};
  line-height: 1.5;
  select {
    max-width: 100%;
  }
`;

const Hint = styled.span`
  color: ${p => p.theme.colors.textLight};
  font-size: 0.88rem;
`;

// Reserve the last line while listening so starting another transcription
// never shifts previous lines or the notes editor below the transcript.
const Progress = styled(Hint)`
  min-height: 1.5em;
`;

const Source = styled.strong<{ $shared: boolean }>`
  color: ${p => (p.$shared ? p.theme.colors.main : p.theme.colors.text)};
  font-size: 0.88rem;
`;

const Log = styled.div`
  max-height: min(36vh, 22rem);
  display: flex;
  > * {
    max-height: inherit;
    width: 100%;
  }
`;
