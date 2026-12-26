/** What a block is at least, and what one without a blank line is at most. */
const BLOCK_CHARS = 4000;
const LONG_BLOCK_CHARS = 5 * BLOCK_CHARS;

/**
 * Cuts Markdown that is still growing into blocks. All but the last stay the
 * same when text is added. A cut is on a blank line between two paragraphs,
 * or anywhere between two lines when there is none for long.
 */
export function streamedBlocks(text: string): string[] {
  const blocks: string[] = [];
  let block = '';
  let from = 0;
  let fence = '';

  for (let at = 0; ; ) {
    const end = text.indexOf('\n', at) + 1;
    // What comes next decides whether a paragraph ends here.
    if (end === 0 || end === text.length) break;
    const line = text.slice(at, end);
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (mark && !fence) fence = mark;
    else if (mark?.startsWith(fence)) fence = '';

    const between =
      !fence && line.trim() === '' && !/[ \t]/.test(text.charAt(end));
    const size = end - from;

    if (size >= (between ? BLOCK_CHARS : LONG_BLOCK_CHARS)) {
      blocks.push(block + text.slice(from, end));
      // Code goes on as code.
      block = fence && `${fence}\n`;
      from = end;
    }

    at = end;
  }

  return [...blocks, block + text.slice(from)];
}
