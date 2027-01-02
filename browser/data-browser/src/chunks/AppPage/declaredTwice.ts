// @wc-ignore-file
const FUNCTION = /^\s*(?:async\s+)?function\s*\*?\s*([\w$]+)/;

/**
 * Names of functions that an app declares twice in one block: inside another
 * function the last one wins without an error, and a model keeps changing the
 * first. Read from the indentation, so only of code that is laid out as usual.
 */
export function declaredTwice(source: string): string[] {
  /** What was declared in the blocks that are open, by indentation. */
  const open = new Map<number, Set<string>>();
  const twice = new Set<string>();

  for (const line of source.split('\n')) {
    if (line.trim() === '') continue;
    const depth = line.length - line.trimStart().length;
    for (const each of open.keys()) if (each > depth) open.delete(each);

    // A second `const` is an error by itself.
    const [, name] = FUNCTION.exec(line) ?? [];
    if (!name) continue;
    const names = open.get(depth) ?? new Set();
    if (names.has(name)) twice.add(name);
    open.set(depth, names.add(name));
  }

  return [...twice];
}
