// @wc-ignore-file
import type { ModelMessage } from 'ai';

/** When it is, for the model: in the person's own time zone, to the minute. */
export function currentTimeNote(now: Date): string {
  const minutes = -now.getTimezoneOffset();
  const local = new Date(now.getTime() + minutes * 60_000).toISOString();
  const offset = new Date(Math.abs(minutes) * 60_000).toISOString();
  const day = now.toLocaleDateString('en', { weekday: 'long' });
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;

  return `[Added by the app: it is now ${day} ${local.slice(0, 10)} ${local.slice(11, 16)}, UTC${minutes < 0 ? '-' : '+'}${offset.slice(11, 16)} (${zone}).]`;
}

/**
 * Tells the model the time at the end of the latest user message. Providers
 * cache a request from its start up to the first difference, so a time in the
 * system prompt made every request be read (and billed) in full.
 */
export function withCurrentTime(
  messages: ModelMessage[],
  now = new Date(),
): ModelMessage[] {
  const latest = messages.findLastIndex(m => m.role === 'user');

  return messages.map((message, i) => {
    if (i !== latest || message.role !== 'user') return message;

    const { content } = message;
    const parts =
      typeof content === 'string'
        ? [{ type: 'text' as const, text: content }]
        : content;

    return {
      ...message,
      content: [
        ...parts,
        { type: 'text' as const, text: currentTimeNote(now) },
      ],
    };
  });
}
