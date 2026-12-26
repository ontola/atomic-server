// @wc-ignore-file
import { Client, core, type Store } from '@tomic/react';

/** A full-text search a view may run: `store.search` with bounded options. */
export interface ViewSearch {
  text: string;
  /** Of any of these classes, or of any class when empty. */
  isA: string[];
  parents: string[];
  limit: number;
}

const MAX_TEXT = 500;
const MAX_LIMIT = 50;
const MAX_PARENTS = 10;
const MAX_CLASSES = 10;

export function parseViewSearch(args: Record<string, unknown>): ViewSearch {
  const { text, parents = [], limit = 20 } = args;
  // One class, or a list as in `newResource`.
  const isA = [args.isA ?? []].flat();

  if (typeof text !== 'string' || text.length > MAX_TEXT)
    throw new Error(`text must be at most ${MAX_TEXT} characters`);

  if (
    isA.length > MAX_CLASSES ||
    !isA.every(c => typeof c === 'string' && Client.isValidSubject(c))
  )
    throw new Error(
      `isA must be the subject of a class, or at most ${MAX_CLASSES}`,
    );

  if (
    !Array.isArray(parents) ||
    parents.length > MAX_PARENTS ||
    !parents.every(p => typeof p === 'string' && Client.isValidSubject(p))
  )
    throw new Error(`parents must be at most ${MAX_PARENTS} subjects`);

  if (
    !Number.isInteger(limit) ||
    (limit as number) < 1 ||
    (limit as number) > MAX_LIMIT
  )
    throw new Error(`limit must be from 1 to ${MAX_LIMIT}`);

  return {
    text,
    isA: isA as string[],
    parents: parents as string[],
    limit: limit as number,
  };
}

/** Subjects matching the search, as the signed-in person would find them. */
export async function runViewSearch(
  store: Store,
  search: ViewSearch,
): Promise<string[]> {
  // The index has no "or": one search for each class.
  const found = await Promise.all(
    (search.isA.length ? search.isA : [undefined]).map(isA =>
      store.search(search.text, {
        limit: search.limit,
        ...(search.parents.length ? { parents: search.parents } : {}),
        ...(isA ? { filters: { [core.properties.isA]: isA } } : {}),
      }),
    ),
  );

  // In turns, so that a class with many matches leaves room for the others.
  const best = Array.from(
    { length: Math.max(...found.map(each => each.length)) },
    (_, rank) => found.flatMap(each => each[rank] ?? []),
  );

  return [...new Set(best.flat())].slice(0, search.limit);
}
