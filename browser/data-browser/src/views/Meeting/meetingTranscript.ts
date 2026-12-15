import {
  CHAT_LOG_ENTRIES,
  currentAgentSubject,
  isAgentSubject,
  type Resource,
} from '@tomic/react';
import { useEffect, useState } from 'react';
import type { LoroDoc } from 'loro-crdt';
import type { MeetingSource } from './meetingCapture';

export interface TranscriptLine {
  key: string;
  source: MeetingSource;
  recorder?: string;
  at: number;
  text: string;
}

// The meeting itself holds this log. Child ChatLog pages remain exclusively
// for chat and follow events, including notifications and unread counts.
export function appendTranscript(
  meeting: Resource,
  source: MeetingSource,
  at: number,
  text: string,
) {
  const doc = meeting.getLoroDoc();
  if (!doc) throw new Error('The meeting is no longer open.');

  // Keep the transcript out of editor undo without excluding pending typing.
  meeting.sealPendingEdits();
  const key = meeting.addChatLogEntry({
    k: 'transcript',
    source,
    c: at,
    t: text,
  });
  if (!key) throw new Error('Could not add the transcript to this meeting.');
  doc.commit({ origin: 'atomic:system:transcript', timestamp: Date.now() });
}

// Resolve the recorder from the persisted author, never the reader or the
// meeting owner. A legacy or missing profile must not hide a transcript.
function recorder(author: string) {
  try {
    const subject = currentAgentSubject(author);

    return isAgentSubject(subject) ? subject : undefined;
  } catch {
    return undefined;
  }
}

export function readTranscript(meeting: Resource): TranscriptLine[] {
  return meeting.listChatLogEntries().flatMap(({ key, entry }) => {
    if (
      entry?.k !== 'transcript' ||
      (entry.source !== 'shared' && entry.source !== 'microphone') ||
      typeof entry.t !== 'string' ||
      !Number.isSafeInteger(entry.c) ||
      Math.abs(entry.c) > 8.64e15
    )
      return [];

    return [
      {
        key,
        source: entry.source,
        recorder: entry.source === 'microphone' ? recorder(entry.a) : undefined,
        at: entry.c,
        text: entry.t,
      },
    ];
  });
}

export function useTranscript(meeting: Resource, doc: LoroDoc | undefined) {
  const [lines, setLines] = useState<TranscriptLine[]>([]);
  useEffect(() => {
    if (!doc) return;
    const update = () => setLines(readTranscript(meeting));
    const off = doc.getMap(CHAT_LOG_ENTRIES).subscribe(update);
    update();

    return off;
  }, [meeting, doc]);

  return lines;
}
