/**
 * The lengths a Markdown text may be cut off at. Where it is cut can change what
 * the rest means, so whoever checks a text beforehand has to try each of them.
 */
export const CUT_LENGTHS = [500, 1000, 1500, 5000] as const;
export type CutLength = (typeof CUT_LENGTHS)[number];

export function truncateMarkdown(value: string, length: number): string {
  if (value.length <= length) {
    return value;
  }

  const head = value.slice(0, length);

  if (head.endsWith('\n')) {
    return head + '...';
  }

  const tail = value.slice(length);
  const firstNewLine = tail.indexOf('\n');

  return (
    value.slice(
      0,
      length + (firstNewLine === -1 ? tail.length : firstNewLine),
    ) + '...'
  );
}

export function markdownToPlainText(markdownString: string): string {
  // Remove images and HTML tags: they have no text worth showing.
  let plainText = markdownString.replace(/!\[[^\]]*\]\([^)]*\)/g, '');
  plainText = plainText.replace(/<[^>]+>/g, '');
  // Remove markdown characters
  plainText = plainText.replace(/#+/g, '');
  plainText = plainText.replace(/\*+/g, '');
  plainText = plainText.replace(/_+/g, '');
  plainText = plainText.replace(/`+/g, '');
  plainText = plainText.replace(/~+/g, '');

  // Remove links
  plainText = plainText.replace(/\[(.*?)\]\((.*?)\)/g, '$1');

  return plainText;
}
