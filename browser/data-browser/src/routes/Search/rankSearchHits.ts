import { canonicalizeScheme } from '@tomic/lib';
import {
  findTitlePhrase,
  searchTokens,
  titlePhraseTokens,
} from '../../helpers/searchResultHint';
import { textFilter } from '../../helpers/textFilter';

/** Unnamed resources display their identifier. Don't match "t" in "atomic:". */
export function searchableTitle(resource?: { subject: string; title: string }) {
  const title = resource?.title;

  return title === resource?.subject ? undefined : title;
}

const BODY_MATCH = 7;

export function searchTerms(query: string) {
  const search = textFilter(query);
  const words = search.term.split(/\s+/);
  // Match the drive index (lib/src/search): one short token searches
  // title word prefixes only. Don't scan chat histories for those queries.
  const titleOnly = words.length === 1 && Array.from(search.term).length < 3;

  function wordPrefixes(tokens: string[]) {
    return words.every(word => tokens.some(token => token.startsWith(word)));
  }

  // The index splits on punctuation. Compare whole consecutive tokens, so
  // "1,2,3" matches "Test 1, 2, 3" ahead of a prefix like "1,2,30".
  // Keep literal matching for single tokens like C++ and #1.
  const tokens = titlePhraseTokens(query);

  function titleRank(value: string) {
    const title = value.trim().toLowerCase();
    if (!title) return BODY_MATCH;
    if (title === search.term) return 0;

    const phrase = findTitlePhrase(title, tokens);
    if (phrase?.length === title.length) return 1;
    if (phrase?.index === 0) return 2;
    if (phrase) return 3;
    if (title.startsWith(search.term)) return 4;
    if (!search.matchesText(title)) return BODY_MATCH;

    return wordPrefixes(searchTokens(title)) ? 5 : 6;
  }

  function matchesTitle(value: string) {
    if (titleOnly) return wordPrefixes(searchTokens(value));

    return search.matchesText(value) || !!findTitlePhrase(value, tokens);
  }

  return { ...search, titleOnly, matchesTitle, titleRank };
}

/**
 * Rank what the indexes found together. Repeated opens break ties within
 * a title tier. Preserve the index order for body and message matches.
 */
export function rankSearchHits(
  query: string,
  subjects: string[],
  titleOf: (subject: string) => string | undefined,
  limit = Infinity,
  opens?: ReadonlyMap<string, number>,
) {
  const search = searchTerms(query);
  const matchedTitles = new Map<string, string>();
  if (!search.term) return { listed: subjects.slice(0, limit), matchedTitles };

  const listed = subjects
    .map(subject => {
      const title = titleOf(subject) ?? '';
      const rank = search.titleRank(title);
      const visits =
        rank === BODY_MATCH
          ? 0
          : (opens?.get(canonicalizeScheme(subject)) ?? 0);

      return { subject, title, rank, visits };
    })
    .sort((a, b) => a.rank - b.rank || b.visits - a.visits)
    .slice(0, limit)
    .map(({ subject, title, rank }) => {
      // Reuse the ranking decision in both palettes. A title hit already
      // explains the result without reading the full document for a snippet.
      if (rank !== BODY_MATCH) matchedTitles.set(subject, title);

      return subject;
    });

  return { listed, matchedTitles };
}
