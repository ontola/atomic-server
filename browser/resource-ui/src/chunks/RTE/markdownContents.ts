// @wc-ignore-file
import ReactMarkdown, { type Options } from 'react-markdown';
import remarkGFM from 'remark-gfm';
import { visit } from 'unist-util-visit';
import { REMARK_PLUGINS } from '../../components/datatypes/markdown/remarkPlugins.js';
import { CUT_LENGTHS, truncateMarkdown } from '../../helpers/markdown.js';
import { imagesInMarkdown } from './markdownImages.js';

export interface MarkdownContents {
  /** The addresses of its images. */
  images: string[];
  /** The resources it mentions, each looked up for its title. */
  mentions: string[];
}

/** What may be loaded where `markdown` is shown: read, edited, or as a document. */
export function markdownContents(markdown: string): MarkdownContents {
  const texts = new Set([
    markdown,
    ...CUT_LENGTHS.map(length => truncateMarkdown(markdown, length)),
  ]);
  const read = [...texts].flatMap(text => [
    readContents(text, REMARK_PLUGINS),
    // As a form shows it, where a `$` is no math.
    readContents(text, [remarkGFM]),
  ]);

  return {
    images: [
      ...new Set([
        ...read.flatMap(({ images }) => images),
        ...imagesInMarkdown(markdown),
        ...imagesWritten(markdown),
      ]),
    ],
    mentions: [...new Set(read.flatMap(({ mentions }) => mentions))],
  };
}

function readContents(
  markdown: string,
  remarkPlugins: Options['remarkPlugins'],
): MarkdownContents {
  const images: string[] = [];
  const mentions: string[] = [];

  const collect = () => (tree: Parameters<typeof visit>[0]) =>
    visit(tree, 'element', ({ tagName, properties }: HastElement) => {
      if (tagName === 'img') images.push(String(properties.src));
      if (tagName === 'mention') mentions.push(String(properties.id));
    });

  ReactMarkdown({
    children: markdown,
    remarkPlugins,
    rehypePlugins: [collect],
  });

  return { images, mentions };
}

interface HastElement {
  tagName: string;
  properties: Record<string, unknown>;
}

/** Those in code too: a server makes a document, and decides by the line what is code. */
const imagesWritten = (markdown: string): string[] =>
  markdown
    .split('![')
    .slice(1)
    .flatMap(rest => /^[^\]]*\]\(\s*<?([^\s)>]+)/.exec(rest)?.[1] ?? []);
