import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  core,
  dataBrowser,
  urls,
  useCanWrite,
  useCurrentAgent,
  useResources,
  useStore,
  useString,
  type Resource,
} from '@tomic/react';
import {
  FaCircle,
  FaMicrophone,
  FaStop,
  FaAlignLeft,
  FaCopy,
  FaTrash,
} from 'react-icons/fa6';
import { styled } from 'styled-components';
import toast from 'react-hot-toast';
import { Button } from '@tomic/ui/components/Button';
import { Checkbox } from '@tomic/ui/components/forms/Checkbox';
import { Row, Column } from '@tomic/ui/components/Row';
import { AtomicLink } from '@tomic/resource-ui/components/AtomicLink';
import {
  ConfirmationDialog,
  ConfirmationDialogTheme,
} from '@tomic/resource-ui/components/ConfirmationDialog';
import { SimpleErrorBlock } from '@components/ErrorLook';
import { SegmentedControl } from '@components/SegmentedControl';
import { ChatMessagesContainer } from '@components/ChatMessagesContainer';
import { MicrophoneSelect } from '@components/AI/MicrophoneSelect';
import { useAISettings } from '@components/AI/AISettingsContext';
import { onManagedLogout } from '@helpers/managed/session';
import {
  useChatLogPages,
  useChatLogRevision,
} from '@tomic/resource-ui/hooks/useChatLog';
import { isFollowEntry } from '@tomic/resource-ui/helpers/chatLog';
import { DRIVE_PROP, sendChatMessage } from '../ChatRoom/ChatRoomView';
import type { MeetingAudioMode } from './meetingCapture';
import { MeetingListener, type ListeningStatus } from './meetingListener';
import { useMeetingWakeLock } from './useMeetingWakeLock';
import {
  deleteTranscripts,
  TranscriptWriter,
  useTranscript,
  useTranscriptLabels,
} from './meetingTranscript';
import { MeetingLevels } from './MeetingLevels';
import { MinutesDraft } from './MinutesDraft';

type Panel = 'setup' | 'log' | undefined;

// The follow events that mark a recording in the meeting chat.
const STARTED = /* @wc-ignore */ 'Started recording.';
const STOPPED = /* @wc-ignore */ 'Stopped recording.';

export function MeetingAudio({
  meeting,
  live,
  children,
}: {
  children: ReactNode;
  meeting: Resource;
  /** Started and not ended. Listening is only offered in a live meeting. */
  live: boolean;
}) {
  const store = useStore();
  const settings = useAISettings();
  const canWrite = useCanWrite(meeting);
  const [agent] = useCurrentAgent();
  const transcript = useTranscript(meeting.subject);
  const [panel, setPanel] = useState<Panel>();
  // Collapsing the transcript keeps edits to an unconfirmed draft.
  const [draft, setDraft] = useState<string>();
  const [status, setStatus] = useState<ListeningStatus>({ phase: 'idle' });
  // Asked again for each meeting: permission is per conversation.
  const [acknowledged, setAcknowledged] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const listener = useRef<MeetingListener | null>(null);
  const recordingLog = useRef(Promise.resolve());
  // The writer reads the latest list when the first line arrives, so a
  // transcript that loads after Start is still reused, not duplicated.
  const transcriptPages = useRef<string[]>([]);
  const active = status.phase !== 'idle';
  const canListen =
    canWrite && settings.enableAISetting && settings.voiceEnabled;
  const [input, setInput] = useState<MeetingAudioMode>('mic');

  useMeetingWakeLock(status.phase === 'listening' && input === 'mic');

  useEffect(() => {
    transcriptPages.current = transcript.pages;
  }, [transcript.pages]);

  useEffect(() => {
    const cancel = () => listener.current?.cancel();

    const unsubscribe = onManagedLogout(() => {
      cancel();
      setDraft(undefined);
    });

    return () => {
      unsubscribe();
      cancel();
    };
  }, [agent?.subject, canListen, settings.enableAI, settings.openRouterApiKey]);

  // Ending the meeting, from here or the panel, stops the local recorder.
  useEffect(() => {
    if (!live) void listener.current?.stop();
  }, [live]);

  useEffect(() => {
    if (!active) return;

    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    const cancel = () => listener.current?.cancel();

    window.addEventListener('beforeunload', warn);
    window.addEventListener('pagehide', cancel);

    return () => {
      window.removeEventListener('beforeunload', warn);
      window.removeEventListener('pagehide', cancel);
    };
  }, [active]);

  // Log both edges of a recording in the meeting chat, in order, so other
  // attendees see that someone records. Retrying transcription logs nothing.
  function logRecording(recording: boolean) {
    recordingLog.current = recordingLog.current
      .then(() =>
        sendChatMessage(store, {
          parent: meeting.subject,
          text: recording ? STARTED : STOPPED,
          extraClasses: [dataBrowser.classes.followEvent],
        }),
      )
      .catch(() => {
        toast.error('Could not log the recording in the meeting chat.');
      });
  }

  function start(mode: MeetingAudioMode) {
    if (listener.current) return;
    setInput(mode);
    const session = new MeetingListener({
      transcript: new TranscriptWriter(
        store,
        meeting.subject,
        () => transcriptPages.current,
        transcript.refresh,
      ),
      mode,
      onRecordingChange: logRecording,
      microphoneId: settings.microphoneId,
      openRouterApiKey: settings.openRouterApiKey,
      transcriptionModel: settings.transcriptionModel,
      update: next => {
        if (next.phase === 'idle') {
          listener.current = null;
          transcript.refresh();
        }

        if (next.phase === 'listening')
          setPanel(current => (current === 'setup' ? 'log' : current));
        setStatus(next);
      },
    });
    listener.current = session;
    void session.start();
  }

  async function handleDelete() {
    setDeleting(true);

    try {
      await deleteTranscripts(store, meeting.subject, transcript.pages);
      setDraft(undefined);
      setPanel(undefined);
      transcript.refresh();
      toast.success('Transcript deleted.');
    } catch {
      toast.error('Could not delete the transcript.');
    }

    setDeleting(false);
  }

  const logOpen = panel === 'log';
  const rows = useTranscriptLabels(
    logOpen ? transcript.lines : [],
    agent?.subject,
  );
  const hasText = transcript.lines.length > 0;
  const recording =
    status.phase === 'listening' || status.phase === 'finishing';
  const showTranscript = hasText || recording;
  const someoneRecords = useSomeoneRecords(meeting);

  // Keep the text sent to the minutes model independent of who is viewing
  // it. Recording on a shared microphone does not identify individual voices.
  const transcriptText = (mode: 'copy' | 'minutes') =>
    rows
      .map(
        line =>
          `[${time(line.at)}] ${mode === 'copy' ? line.label : line.source}: ${line.text}`,
      )
      .join('\n');

  return (
    <AudioSection gap='0.8rem'>
      {live && (recording || someoneRecords) && (
        <RecordingBanner role='status'>
          <FaCircle aria-hidden='true' />
          This meeting is being recorded and transcribed.
        </RecordingBanner>
      )}
      <MeetingActions center gap='0.5rem'>
        {!active && canListen && live && (
          <Button
            subtle
            aria-expanded={panel === 'setup'}
            onClick={() => {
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
      {status.phase === 'listening' && <MeetingLevels status={status} />}
      {(status.phase === 'idle' || status.phase === 'retry') &&
        status.message && (
          <SimpleErrorBlock role='alert'>{status.message}</SimpleErrorBlock>
        )}
      {panel === 'setup' && canListen && live && !active && (
        <ListeningSetup
          meeting={meeting}
          start={start}
          close={() => setPanel(undefined)}
          acknowledged={acknowledged}
          acknowledge={() => setAcknowledged(true)}
        />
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
              {recording && (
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
            <Row center wrapItems gap='0.6rem'>
              <Button
                ghost
                onClick={() =>
                  void navigator.clipboard
                    .writeText(transcriptText('copy'))
                    .then(() => toast.success('Transcript copied.'))
                    .catch(() => toast.error('Could not copy the transcript.'))
                }
              >
                <FaCopy /> Copy transcript
              </Button>
              {canWrite && !active && (
                <Button
                  ghost
                  disabled={deleting}
                  onClick={() => setConfirmDelete(true)}
                >
                  <FaTrash /> Delete transcript
                </Button>
              )}
              <Spacer />
              <Hint>Visible to everyone who can read this meeting.</Hint>
            </Row>
          )}
          {!active && canWrite && settings.enableAI && hasText && (
            <MinutesDraft
              subject={meeting.subject}
              transcript={transcriptText('minutes')}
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
      <ConfirmationDialog
        show={confirmDelete}
        bindShow={setConfirmDelete}
        title='Delete transcript?'
        confirmLabel='Delete transcript'
        theme={ConfirmationDialogTheme.Alert}
        onConfirm={() => void handleDelete()}
      >
        <p>
          This deletes the transcript of every recording in this meeting, with
          its history. The notes and the chat stay.
        </p>
        <p>
          A server set to keep every change keeps that history anyway, and
          devices that synced the transcript remove it when they next connect.
        </p>
      </ConfirmationDialog>
    </AudioSection>
  );
}

/**
 * Whether someone's last recording event in the meeting chat is a start.
 * This reads the follow events every reader of the meeting can see.
 */
function useSomeoneRecords(meeting: Resource) {
  const [drive] = useString(meeting, DRIVE_PROP);
  const { pages } = useChatLogPages(
    core.properties.parent,
    meeting.subject,
    drive,
  );
  const resources = useResources(pages);
  const revision = useChatLogRevision(pages);

  return useMemo(() => {
    void revision;
    const last = new Map<string, { at: number; recording: boolean }>();

    for (const page of resources.values()) {
      for (const { entry } of page.listChatLogEntries()) {
        if (
          !isFollowEntry(entry) ||
          (entry.t !== STARTED && entry.t !== STOPPED)
        )
          continue;
        const previous = last.get(entry.a);
        if (previous && previous.at > entry.c) continue;
        last.set(entry.a, { at: entry.c, recording: entry.t === STARTED });
      }
    }

    return [...last.values()].some(({ recording }) => recording);
  }, [resources, revision]);
}

/** Whether anyone, signed in or not, can read the meeting. */
function usePubliclyReadable(meeting: Resource) {
  const [publiclyReadable, setPubliclyReadable] = useState(false);

  useEffect(() => {
    let cancelled = false;
    meeting.getRights().then(
      rights =>
        !cancelled &&
        setPubliclyReadable(
          rights.some(right => right.for === urls.instances.publicAgent),
        ),
      () => undefined,
    );

    return () => {
      cancelled = true;
    };
  }, [meeting]);

  return publiclyReadable;
}

function ListeningSetup({
  meeting,
  start,
  close,
  acknowledged,
  acknowledge,
}: {
  meeting: Resource;
  start: (mode: MeetingAudioMode) => void;
  close: () => void;
  acknowledged: boolean;
  acknowledge: () => void;
}) {
  const { enableAI, openRouterApiKey, hostedAI } = useAISettings();
  const [checked, setChecked] = useState(false);
  const [confirmPublic, setConfirmPublic] = useState(false);
  const publiclyReadable = usePubliclyReadable(meeting);
  const needsAcknowledgment = !acknowledged;
  const supportsSharing = !!navigator.mediaDevices?.getDisplayMedia;
  const [mode, setMode] = useState<MeetingAudioMode>(
    supportsSharing && !window.matchMedia('(pointer: coarse)').matches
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
          options={[
            { value: 'shared', label: 'Microphone + shared audio' },
            { value: 'mic', label: 'Microphone only' },
          ]}
          value={mode}
          onChange={setMode}
        />
      )}
      <Row center wrapItems gap='0.6rem'>
        <label htmlFor='meeting-mic'>Microphone</label>
        <MicrophoneSelect id='meeting-mic' />
      </Row>
      {mode === 'shared' && (
        <p>
          Choose your Google Meet tab or a window or screen with audio sharing
          turned on. Use headphones to avoid echoes. Atomic ignores video.
        </p>
      )}
      {mode === 'mic' && (
        <p>
          Place your phone near the middle of the table. Keep this page open and
          the screen on.
        </p>
      )}
      <Hint>
        {openRouterApiKey
          ? 'Audio goes to OpenRouter for transcription using your key.'
          : 'Audio goes to OpenRouter for transcription using Atomic credits.'}{' '}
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
            if (needsAcknowledgment) acknowledge();
            if (publiclyReadable) setConfirmPublic(true);
            else start(mode);
          }}
        >
          Start listening
        </Button>
        <Button ghost onClick={close}>
          Cancel
        </Button>
      </Row>
      <ConfirmationDialog
        show={confirmPublic}
        bindShow={setConfirmPublic}
        title='This meeting is public'
        confirmLabel='Start listening'
        theme={ConfirmationDialogTheme.Alert}
        onConfirm={() => start(mode)}
      >
        <p>
          Anyone with the link can read this meeting, so anyone can read its
          transcript too.
        </p>
      </ConfirmationDialog>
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

const RecordingBanner = styled.div`
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.5rem 0.8rem;
  border-radius: ${p => p.theme.radius};
  background: ${p => p.theme.colors.bg1};
  font-weight: 500;
  > svg {
    flex-shrink: 0;
    width: 0.6rem;
    color: ${p => p.theme.colors.alert};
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
