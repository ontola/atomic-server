// @wc-ignore-file
import type { JSONContent } from '@tiptap/core';

// Only interpret headings and bullets. Model text, including HTML, links and
// resource references, must never create embeds or fetch external content.
export function minutesContent(draft: string): JSONContent[] {
  const blocks: JSONContent[] = [];

  for (const raw of draft.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;

    const heading = /^#{1,6}\s+(.+)/.exec(line);
    const bullet = /^[-*]\s+(.+)/.exec(line);
    const content = [
      { type: 'text', text: heading?.[1] ?? bullet?.[1] ?? line },
    ];

    if (heading) {
      blocks.push({ type: 'heading', attrs: { level: 2 }, content });
    } else if (bullet) {
      if (blocks.at(-1)?.type !== 'bulletList')
        blocks.push({ type: 'bulletList', content: [] });
      blocks.at(-1)?.content?.push({
        type: 'listItem',
        content: [{ type: 'paragraph', content }],
      });
    } else {
      blocks.push({ type: 'paragraph', content });
    }
  }

  return blocks;
}
