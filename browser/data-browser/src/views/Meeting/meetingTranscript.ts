import {
  commits,
  core,
  currentAgentSubject,
  dataBrowser,
  isAgentSubject,
  sameAgent,
  useCollection,
  useResources,
  useStore,
  type Resource,
  type Store,
} from '@tomic/react';
import { useEffect, useMemo, useState } from 'react';
import { useChatLogRevision } from '@tomic/resource-ui/hooks/useChatLog';
import type { MeetingSource } from './meetingCapture';

export interface TranscriptLine {
  key: string;
  source: MeetingSource;
  recorder?: string;
  at: number;
  text: string;
}

// The transcript is its own resource, a child of the meeting: deleting it
// removes the lines and their history, while the meeting's notes and chat
// stay. Its rights default to the meeting's. The lines use the compact
// ChatLog entry format, in the transcript's own Loro document.
const ONLY_TRANSCRIPTS = [
  {
    property: core.properties.isA,
    value: dataBrowser.classes.meetingTranscript,
  },
];

// A transcript this client just created is not in a collection until the
// server has answered. The next recording must still find it.
const created = new WeakMap<Store, Map<string, Set<string>>>();

function createdFor(store: Store, meeting: string) {
  let byMeeting = created.get(store);
  if (!byMeeting) created.set(store, (byMeeting = new Map()));
  let subjects = byMeeting.get(meeting);
  if (!subjects) byMeeting.set(meeting, (subjects = new Set()));

  return subjects;
}

/**
 * Appends one recording's lines. A new transcript is first saved empty, so
 * its genesis commit, which the server keeps, holds no line.
 */
export class TranscriptWriter {
  private page?: Resource;

  public constructor(
    private store: Store,
    private meeting: string,
    /** The transcripts the meeting already has, oldest first. */
    private existing: () => string[],
    /** Lets the view list a transcript this writer created. */
    private onCreated?: () => void,
  ) {}

  public async append(source: MeetingSource, at: number, text: string) {
    if (!this.page) {
      // Reuse the oldest transcript that still loads.
      for (const subject of this.existing()) {
        const page = await this.store.getResource(subject);

        if (!page.error) {
          this.page = page;
          break;
        }
      }
    }

    if (!this.page) {
      const page = await this.store.newResource({
        parent: this.meeting,
        isA: dataBrowser.classes.meetingTranscript,
      });
      await page.save();
      createdFor(this.store, this.meeting).add(page.subject);
      this.store.notifyResourceManuallyCreated(page);
      this.onCreated?.();
      this.page = page;
    }

    const key = this.page.addChatLogEntry({
      k: /* @wc-ignore */ 'transcript',
      source,
      c: at,
      t: text,
    });
    if (!key) throw new Error(/* @wc-ignore */ 'Transcript is not loaded');
  }

  public async save() {
    if (!this.page) return;
    await this.page.save();
    // Saving commits the entries to the Loro document; tell the view.
    this.store.notifyResourceUpdated(this.page);
  }
}

/** Destroys every transcript of the meeting, with its history. */
export async function deleteTranscripts(
  store: Store,
  meeting: string,
  subjects: string[],
) {
  for (const subject of subjects) {
    const page = await store.getResource(subject);
    if (!page.error) await page.destroy();
    createdFor(store, meeting).delete(subject);
  }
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

export function readTranscript(page: Resource): TranscriptLine[] {
  return page.listChatLogEntries().flatMap(({ key, entry }) => {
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

/** The meeting's transcript resources and their lines, by capture time. */
export function useTranscript(meeting: string) {
  const store = useStore();
  const { collection } = useCollection(
    {
      property: core.properties.parent,
      value: meeting,
      filters: ONLY_TRANSCRIPTS,
      sort_by: commits.properties.createdAt,
    },
    { preferServer: true },
  );
  const [queried, setQueried] = useState<string[]>([]);
  const [refreshes, setRefreshes] = useState(0);

  useEffect(() => {
    if (collection.value !== meeting) return;
    let cancelled = false;
    collection.getAllMembers().then(
      members => !cancelled && setQueried(members),
      () => undefined,
    );

    return () => {
      cancelled = true;
    };
  }, [collection, meeting, refreshes]);

  // One key for the queried and the locally created transcripts, so the
  // subscriptions below only change when the set of transcripts does.
  const seen = new Set(queried.map(page => store.normalizeSubject(page)));
  const pagesKey = [
    ...queried,
    ...[...createdFor(store, meeting)].filter(page => !seen.has(page)),
  ].join('\n');
  const pages = useMemo(
    () => (pagesKey ? pagesKey.split('\n') : []),
    [pagesKey],
  );
  const resources = useResources(pages);
  const revision = useChatLogRevision(pages);
  const lines = useMemo(() => {
    void revision;

    return [...resources.values()]
      .flatMap(resource => (resource.error ? [] : readTranscript(resource)))
      .sort((a, b) => a.at - b.at);
  }, [resources, revision]);

  return {
    pages,
    lines,
    refresh: () => setRefreshes(n => n + 1),
  };
}

export type LabeledLine = TranscriptLine & { label: string };

/**
 * Labels relative to the viewer: "You", the recorder's profile name, or
 * "Others" for shared app audio. A source may hold several speakers.
 */
export function useTranscriptLabels(
  lines: TranscriptLine[],
  viewer: string | undefined,
): LabeledLine[] {
  const recorders = useMemo(() => {
    const authors = new Set<string>();

    for (const { recorder: author } of lines) {
      if (author && !(viewer && sameAgent(author, viewer))) authors.add(author);
    }

    return [...authors];
  }, [lines, viewer]);
  const profiles = useResources(recorders);

  return lines.map(line => {
    const author = line.recorder;
    const name = author && profiles.get(author)?.get(core.properties.name);
    const label =
      line.source === 'shared'
        ? 'Others'
        : author && viewer && sameAgent(author, viewer)
          ? 'You'
          : typeof name === 'string' && name.trim()
            ? name.trim()
            : 'Someone';

    return { ...line, label };
  });
}
