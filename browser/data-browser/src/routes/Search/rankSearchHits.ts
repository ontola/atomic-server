import { textFilter } from '../../helpers/textFilter';

/** Unnamed resources display their identifier. Don't match "t" in "atomic:". */
export function searchableTitle(resource?: { subject: string; title: string }) {
  return resource?.title === resource?.subject ? undefined : resource?.title;
}

export function searchTerms(query: string) {
  const search = textFilter(query);
  const words = search.term.split(/\s+/);
  // Match the drive index (lib/src/search): one short token searches
  // title word prefixes only. Don't scan chat histories for those queries.
  const titleOnly = words.length === 1 && Array.from(search.term).length < 3;

  function wordPrefixes(value: string) {
    const tokens = value.toLowerCase().split(/[^\p{L}\p{N}]+/u);

    return words.every(word => tokens.some(token => token.startsWith(word)));
  }

  return { ...search, titleOnly, wordPrefixes };
}

/**
 * Rank what the indexes found together. Equal matches retain their original
 * relevance order. In particular a hit in a chat message competes with a
 * document body, and a chat title competes with every other title.
 */
export function rankSearchHits(
  query: string,
  subjects: string[],
  titleOf: (subject: string) => string | undefined,
  limit = Infinity,
): string[] {
  const search = searchTerms(query);
  if (!search.term) return subjects.slice(0, limit);

  function rank(subject: string) {
    const title = titleOf(subject)?.trim().toLowerCase();
    if (!title) return 4;
    if (title === search.term) return 0;
    if (title.startsWith(search.term)) return 1;
    if (!search.matchesText(title)) return 4;

    return search.wordPrefixes(title) ? 2 : 3;
  }

  return subjects
    .map(subject => ({ subject, rank: rank(subject) }))
    .sort((a, b) => a.rank - b.rank)
    .slice(0, limit)
    .map(hit => hit.subject);
}
