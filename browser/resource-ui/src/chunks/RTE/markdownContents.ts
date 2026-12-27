// @wc-ignore-file
import ReactMarkdown from 'react-markdown';
import remarkGFM from 'remark-gfm';
import { visit } from 'unist-util-visit';
import { remarkMention } from '../../components/datatypes/markdown/MarkdownMention.js';
import { imagesInMarkdown } from './markdownImages.js';

export interface MarkdownContents {
  /** The addresses of its images. */
  images: string[];
  /** The resources it mentions, each looked up for its title. */
  mentions: string[];
}

/** What may be loaded where `markdown` is shown: read, edited, or as a document. */
export function markdownContents(markdown: string): MarkdownContents {
  const { images, mentions } = readContents(markdown);

  return {
    images: [
      ...new Set([
        ...images,
        ...imagesInMarkdown(markdown),
        ...imagesWritten(markdown),
      ]),
    ],
    mentions,
  };
}

/** What `Markdown` makes of it. */
function readContents(markdown: string): MarkdownContents {
  const images: string[] = [];
  const mentions: string[] = [];

  const collect = () => (tree: Parameters<typeof visit>[0]) =>
    visit(tree, 'element', ({ tagName, properties }: HastElement) => {
      if (tagName === 'img') images.push(String(properties.src));
      if (tagName === 'mention') mentions.push(String(properties.id));
    });

  ReactMarkdown({
    children: markdown,
    remarkPlugins: [remarkGFM, remarkMention],
    rehypePlugins: [collect],
  });

  return { images, mentions };
}

interface HastElement {
  tagName: string;
  properties: Record<string, unknown>;
}

/**
 * Those in code too. `Markdown` cuts a long text off, which can leave code open
 * so that it is no code, and a server decides by the line what is code.
 */
const imagesWritten = (markdown: string): string[] =>
  markdown
    .split('![')
    .slice(1)
    .flatMap(rest => /^[^\]]*\]\(\s*<?([^\s)>]+)/.exec(rest)?.[1] ?? []);
