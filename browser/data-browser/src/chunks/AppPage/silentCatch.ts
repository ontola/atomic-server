// @wc-ignore-file
const EMPTY = /(?:\s|\/\*(?:(?!\*\/)[\s\S])*\*\/|\/\/[^\n]*\n)*/.source;
const CATCH = new RegExp(`\\bcatch\\s*(?:\\([^)]*\\)\\s*)?\\{${EMPTY}\\}`, 'g');
const WRITES = /\.(?:newResource|save|apply|destroy|upload)\(/;

/**
 * The lines where an app catches the error of a write and does nothing with
 * it: then nobody hears that nothing was saved, not a person and not who tries
 * the app. Looks back to the last `try`, so of one in another only the inner.
 */
export function silentCatches(source: string): number[] {
  return [...source.matchAll(CATCH)].flatMap(({ index }) => {
    const before = source.slice(0, index);
    const tried = before.slice(
      before.search(/\btry\s*\{(?![\s\S]*\btry\s*\{)/),
    );

    return WRITES.test(tried) ? [before.split('\n').length] : [];
  });
}
