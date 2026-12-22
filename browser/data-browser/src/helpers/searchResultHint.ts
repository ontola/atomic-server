export type SearchMatchField = 'title' | 'description' | 'document' | 'message';

export interface SearchResultHint {
  field: SearchMatchField;
  label: string;
  before: string;
  match: string;
  after: string;
}

interface SearchableFields {
  /** The AI chat message a search found. */
  message?: string | null;
  title?: string | null;
  description?: string | null;
  document?: string | null;
}

interface TextMatch {
  index: number;
  length: number;
}

const MAX_SNIPPET_LENGTH = 120;
const WORD_RE = /[\p{L}\p{N}]+/gu;

export function getSearchResultHint(
  query: string,
  fields: SearchableFields,
): SearchResultHint | null {
  const trimmedQuery = query.trim();

  if (!trimmedQuery) {
    return null;
  }

  // The row already displays the title, so prefer the richer context that
  // explains where a match occurs inside the resource.
  const candidates: Array<{
    field: SearchMatchField;
    label: string;
    text: string | null | undefined;
  }> = [
    { field: 'message', label: 'In chat', text: fields.message },
    { field: 'document', label: 'In document', text: fields.document },
    {
      field: 'description',
      label: 'In description',
      text: fields.description,
    },
    { field: 'title', label: 'Matched title', text: fields.title },
  ];

  for (const candidate of candidates) {
    if (!candidate.text) {
      continue;
    }

    const match = findTextMatch(candidate.text, trimmedQuery, candidate.field);

    if (match) {
      return {
        field: candidate.field,
        label: candidate.label,
        ...excerptAroundMatch(candidate.text, match),
      };
    }
  }

  return null;
}

function findTextMatch(
  text: string,
  query: string,
  field: SearchMatchField,
): TextMatch | null {
  // Only inspect the prefix at each word boundary. A match near the
  // start of a long document can return before reading the rest.
  const lowerQuery = lowercase(query);

  for (const word of text.matchAll(WORD_RE)) {
    const length = prefixLength(text, word.index, lowerQuery);
    if (length) return { index: word.index, length };
  }

  // Exhaust exact/prefix candidates before considering any fuzzy match.
  const queryTokens = searchTokens(query);

  if (field === 'title') {
    const phrase = findTitlePhrase(text, titlePhraseTokens(query, queryTokens));
    if (phrase) return phrase;
  }

  for (const token of queryTokens) {
    if (token === lowerQuery) continue;

    for (const word of text.matchAll(WORD_RE)) {
      const length = prefixLength(word[0], 0, token);
      if (length) return { index: word.index, length };
    }
  }

  for (const token of queryTokens) {
    const chars = Array.from(token);
    if (chars.length < 2) continue;

    for (const wordMatch of text.matchAll(WORD_RE)) {
      if (fuzzyPrefixMatches(chars, lowercase(wordMatch[0]))) {
        return { index: wordMatch.index, length: wordMatch[0].length };
      }
    }
  }

  return null;
}

const NON_ASCII = /[\u0080-\uFFFF]/;

/** Locale-independent per-code-point casing, matching Rust's tokenizer. */
function lowercase(value: string) {
  return NON_ASCII.test(value)
    ? Array.from(value, character => character.toLowerCase()).join('')
    : value.toLowerCase();
}

function prefixLength(text: string, start: number, query: string) {
  // Keep the source length separate: one İ lowercases to two code units.
  let offset = 0;
  let length = 0;

  for (const character of text.slice(start)) {
    const lower = character.toLowerCase();
    length += character.length;

    if (offset + lower.length >= query.length) {
      return lower.startsWith(query.slice(offset)) ? length : 0;
    }

    if (!query.startsWith(lower, offset)) return 0;
    offset += lower.length;
  }

  return 0;
}

export function searchTokens(value: string): string[] {
  return value.match(WORD_RE)?.map(lowercase) ?? [];
}

/** Ignore common separators, but keep meaningful symbols such as C++ or C#. */
export function titlePhraseTokens(query: string, tokens = searchTokens(query)) {
  return /[^\p{L}\p{N}\p{Pd}\s,.:/_]/u.test(query) ? [] : tokens;
}

/** Match consecutive whole words regardless of separators. Keep the source
 * offsets for highlighting. Only tokenize titles this way, never long bodies. */
export function findTitlePhrase(
  title: string,
  tokens: string[],
): TextMatch | null {
  if (tokens.length < 2) return null;
  const words = [...title.matchAll(WORD_RE)];
  const start = words.findIndex(
    (_, i) =>
      i + tokens.length <= words.length &&
      tokens.every((token, j) => lowercase(words[i + j][0]) === token),
  );
  if (start < 0) return null;
  const index = words[start].index;
  const last = words[start + tokens.length - 1];

  return { index, length: last.index + last[0].length - index };
}

function fuzzyPrefixMatches(queryChars: string[], word: string): boolean {
  const wordChars = Array.from(word);
  const minLength = Math.max(1, queryChars.length - 1);
  const maxLength = Math.min(wordChars.length, queryChars.length + 1);

  for (let length = minLength; length <= maxLength; length++) {
    if (editDistanceAtMostOne(queryChars, wordChars.slice(0, length))) {
      return true;
    }
  }

  return false;
}

function editDistanceAtMostOne(a: string[], b: string[]): boolean {
  if (Math.abs(a.length - b.length) > 1) {
    return false;
  }

  let aIndex = 0;
  let bIndex = 0;
  let edits = 0;

  while (aIndex < a.length && bIndex < b.length) {
    if (a[aIndex] === b[bIndex]) {
      aIndex++;
      bIndex++;
      continue;
    }

    edits++;

    if (edits > 1) {
      return false;
    }

    if (a.length > b.length) {
      aIndex++;
    } else if (b.length > a.length) {
      bIndex++;
    } else {
      aIndex++;
      bIndex++;
    }
  }

  return edits + Number(aIndex < a.length || bIndex < b.length) <= 1;
}

function excerptAroundMatch(
  text: string,
  match: TextMatch,
): Pick<SearchResultHint, 'before' | 'match' | 'after'> {
  match = { ...match, length: Math.min(match.length, MAX_SNIPPET_LENGTH) };
  const contextBudget = MAX_SNIPPET_LENGTH - match.length;
  const leftBudget = Math.max(0, Math.floor(contextBudget / 2));
  const rightBudget = Math.max(0, contextBudget - leftBudget);
  const rawStart = Math.max(0, match.index - leftBudget);
  const rawEnd = Math.min(
    text.length,
    match.index + match.length + rightBudget,
  );
  const start = findReadableStart(text, rawStart, match.index);
  const end = findReadableEnd(text, rawEnd, match.index + match.length);
  const before = text.slice(start, match.index);
  const matchedText = text.slice(match.index, match.index + match.length);
  const after = text.slice(match.index + match.length, end);

  return {
    before: `${start > 0 ? '…' : ''}${before}`,
    match: matchedText,
    after: `${after}${end < text.length ? '…' : ''}`,
  };
}

function findReadableStart(
  text: string,
  start: number,
  matchStart: number,
): number {
  if (start === 0) {
    return 0;
  }

  const nextSpace = text.indexOf(' ', start);

  return nextSpace >= 0 && nextSpace < matchStart ? nextSpace + 1 : start;
}

function findReadableEnd(text: string, end: number, matchEnd: number): number {
  if (end === text.length) {
    return end;
  }

  const previousSpace = text.lastIndexOf(' ', end);

  return previousSpace > matchEnd ? previousSpace : end;
}
