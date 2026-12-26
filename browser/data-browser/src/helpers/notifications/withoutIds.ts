// @wc-ignore-file
import { identifierBody, isAtomicIdentifier, truncateUrl } from '@tomic/react';

/** The length `useTitle` cuts a subject to. */
const TITLE_LENGTH = 40;

/**
 * An Atomic identifier in running text. A `:` or `.` after it is punctuation,
 * not part of the id. Only agent ids may be short: the others need the length
 * of a real id, so a word after `atomic:` stays.
 */
const ID =
  /(?:atomic|did:ad):(?:(agent:)[\w+/-]+|(?:[a-z]+:)?[\w+/-]{20,})={0,2}(?:[?#][\w%&=:+/.-]*[\w=/-])?/g;

/** Ids inside a URL, a mention (`[@id="…"]`) or a Markdown link are not shown. */
const IN_MARKUP = /(?:[\w/"]|\]\()$/;

/**
 * `text` with every bare agent id replaced by that agent's name, or `someone`
 * when it isn't known, and every other bare id by `item` (kept without one).
 * Servers used to write ids into the notifications they stored. Callers supply
 * the translated fallbacks.
 */
export function withoutIds(
  text: string,
  names: [agent: string, name: string | undefined][],
  someone: string,
  item?: string,
): string {
  return text.replace(ID, (id: string, agent: string, offset: number) => {
    if (IN_MARKUP.test(text.slice(Math.max(0, offset - 2), offset))) return id;
    if (!agent) return item ?? id;

    const key = identifierBody(id);

    return names.find(([s]) => identifierBody(s) === key)?.[1] ?? someone;
  });
}

/**
 * A title fit to show for a resource, or undefined when it has no name: it
 * then titles as its own (cut off) subject.
 */
export function itemName(
  title: string | undefined,
  subject: string,
): string | undefined {
  const name = title?.trim();

  if (
    !name ||
    isAtomicIdentifier(name) ||
    name === subject ||
    name === truncateUrl(subject, TITLE_LENGTH)
  ) {
    return undefined;
  }

  return name;
}
