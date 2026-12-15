// @wc-ignore-file: parses what people type; no UI text here.
import { plainLabel, type RecordedMention } from './chatMention';
import { parseDueWords } from './dates/dueWords';

/** The command word. */
export const ASSIGN_COMMAND = '/assign';

interface Range {
  start: number;
  end: number;
}

/**
 * `/assign @Michiel tomorrow can you check the numbers?` as read from the
 * composer: the `/assign` token, the picked mentions right after it (the
 * assignees) and an optional plain date right after those.
 */
export interface AssignCommand {
  /** Where `/assign` is in the text. */
  token: Range;
  /** Agent subjects, in the order they were typed, once each. */
  assignees: string[];
  /** Their labels, for the chip. */
  labels: string[];
  /** `YYYY-MM-DD`, the local civil day. */
  due?: string;
  /** Where the date words are in the text. */
  dueRange?: Range;
}

const TOKEN = /(^|\s)\/assign(?=\s|$)/i;
/** What may end a mention label (as `serializeMentions` has it). */
const LABEL_END = /[\s.,;:!?)]/;

/**
 * Finds the `/assign` command in `text`: the token must start the text or
 * follow whitespace, and be followed by whitespace or the end. Only mentions
 * that were picked (`mentions`) count as assignees; typed `@text` does not.
 */
export function findAssignCommand(
  text: string,
  mentions: RecordedMention[],
  today: Date = new Date(),
): AssignCommand | undefined {
  const match = TOKEN.exec(text);

  if (!match) return undefined;

  const start = match.index + match[1].length;
  const token = { start, end: start + ASSIGN_COMMAND.length };
  // The newest pick of a label wins, like `serializeMentions`.
  const byLabel = new Map<string, string>();

  for (const m of mentions) {
    const label = plainLabel(m.label);

    if (label) byLabel.set(label, m.id);
  }

  const labels = [...byLabel.keys()].sort((a, b) => b.length - a.length);
  const assignees: string[] = [];
  const names: string[] = [];
  let pos = token.end;

  for (;;) {
    const at = skip(text, pos, /[\s,]/);

    if (text[at] !== '@') break;

    const label = labels.find(
      l =>
        text.startsWith(l, at + 1) &&
        (at + 1 + l.length === text.length ||
          LABEL_END.test(text[at + 1 + l.length])),
    );

    if (!label) break;

    const id = byLabel.get(label)!;

    if (!assignees.includes(id)) {
      assignees.push(id);
      names.push(label);
    }

    pos = at + 1 + label.length;
  }

  const command: AssignCommand = { token, assignees, labels: names };
  const dateStart = skip(text, pos, /[\s,]/);

  if (dateStart === pos && pos !== text.length) return command;

  // The longest phrase that is a date: `20 december` before `20`.
  const words = /^(\S+)(\s+(\S+))?/.exec(text.slice(dateStart));

  if (!words) return command;

  for (const phrase of [words[0], words[1]]) {
    const due = parseDueWords(phrase, today);

    if (due) {
      return {
        ...command,
        due,
        dueRange: { start: dateStart, end: dateStart + phrase.length },
      };
    }
  }

  return command;
}

/**
 * The message as it is stored: without the `/assign` token and the date
 * words. The mentions stay.
 */
export function stripAssignCommand(text: string, command: AssignCommand) {
  let result = text;

  if (command.dueRange) result = removeRange(result, command.dueRange);

  return removeRange(result, command.token).trim();
}

/** The text without the `/assign` token, for cancelling it (Escape). */
export function removeAssignToken(text: string, command: AssignCommand) {
  return removeRange(text, command.token);
}

/** The text without the date words, when the date chip is removed. */
export function removeDueWords(text: string, command: AssignCommand) {
  return command.dueRange ? removeRange(text, command.dueRange) : text;
}

/**
 * Cmd/Ctrl+J in the composer: `/assign @` at the caret (or only `@` after an
 * assignee when there is a command already), so the mention picker opens.
 */
export function insertAssignCommand(
  text: string,
  caret: number,
  command: AssignCommand | undefined,
): { text: string; caret: number } {
  const before = text.slice(0, caret);
  const space = before === '' || /\s$/.test(before) ? '' : ' ';
  const insert = command ? `${space}@` : `${space}${ASSIGN_COMMAND} @`;
  const after = text.slice(caret);
  const next =
    before + insert + (after === '' || /^\s/.test(after) ? '' : ' ') + after;

  return { text: next, caret: caret + insert.length };
}

/**
 * The `/` being typed as a command at the caret, when it could still become
 * `/assign`: for the one-line hint.
 */
export function findCommandHint(
  text: string,
  caret: number,
): Range | undefined {
  const match = /(^|\s)(\/[a-z]*)$/i.exec(text.slice(0, caret));

  if (!match) return undefined;

  const typed = match[2].toLowerCase();

  if (!ASSIGN_COMMAND.startsWith(typed) || typed === ASSIGN_COMMAND) {
    return undefined;
  }

  return { start: caret - typed.length, end: caret };
}

/** Replaces the typed `/as` with `/assign @`, so the picker opens. */
export function completeCommand(
  text: string,
  hint: Range,
): { text: string; caret: number } {
  const insert = `${ASSIGN_COMMAND} @`;

  return {
    text: text.slice(0, hint.start) + insert + text.slice(hint.end),
    caret: hint.start + insert.length,
  };
}

function skip(text: string, from: number, re: RegExp): number {
  let i = from;

  while (i < text.length && re.test(text[i])) i++;

  return i;
}

/** Removes `range` and the spaces after it (or before it, at the end). */
function removeRange(text: string, { start, end }: Range): string {
  let s = start;
  let e = end;

  while (e < text.length && /[ \t]/.test(text[e])) e++;

  if (e === text.length) {
    while (s > 0 && /[ \t]/.test(text[s - 1])) s--;
  }

  return text.slice(0, s) + text.slice(e);
}
