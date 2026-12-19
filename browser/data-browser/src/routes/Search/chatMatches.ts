// @wc-ignore-file
import { searchTerms } from './rankSearchHits';

export type ChatMatchKind = 'dm' | 'ai';

/** One readable message of an AI chat, addressed by its log entry id. */
export interface ChatLine {
  id: string;
  text: string;
}

export interface ChatCandidate {
  subject: string;
  kind: ChatMatchKind;
  /** Member names (DM) or the chat title (AI chat). */
  names: string[];
  /** Messages already in this session's store. Never fetched per query. */
  messages?: () => ChatLine[];
}

export interface ChatMatch {
  subject: string;
  kind: ChatMatchKind;
  /** A conversation is named after its other members. */
  title?: string;
  /** What matched: a name or title, or the text of a message. */
  via: 'name' | 'message';
  /** The message that matched, so a result can open the chat there. */
  hit?: ChatLine;
}

/** The readable text of an AI chat log entry: `t`, or the text parts of
 *  `parts` (a JSON string). Reasoning, tool calls and files are skipped. */
export function entryText(entry: { t?: unknown; parts?: unknown }): string {
  if (typeof entry.t === 'string' && entry.t) return entry.t;
  if (typeof entry.parts !== 'string') return '';

  try {
    const parts: unknown = JSON.parse(entry.parts);

    if (!Array.isArray(parts)) return '';

    return parts
      .filter(
        (part): part is { type: 'text'; text: string } =>
          part?.type === 'text' && typeof part.text === 'string',
      )
      .map(part => part.text)
      .join('\n');
  } catch {
    return '';
  }
}

/**
 * The chats a search query finds, name and title matches first, then chats
 * found by a message. Each chat appears once, in the order given.
 */
export function findChatMatches(
  query: string,
  candidates: ChatCandidate[],
): ChatMatch[] {
  const search = searchTerms(query);
  if (!search.term) return [];

  const byName: ChatMatch[] = [];
  const byMessage: ChatMatch[] = [];

  for (const { subject, kind, names, messages } of candidates) {
    if (names.some(search.matchesTitle)) {
      byName.push({
        subject,
        kind,
        via: 'name',
        title: kind === 'dm' ? names.join(', ') : undefined,
      });
    } else if (!search.titleOnly && messages) {
      const hit = messages().find(line => search.matchesText(line.text));
      if (hit) byMessage.push({ subject, kind, via: 'message', hit });
    }
  }

  return [...byName, ...byMessage];
}
