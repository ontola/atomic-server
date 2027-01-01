// @wc-ignore-file
import type { JSONContent } from '@tiptap/core';
import { MarkdownManager } from '@tiptap/markdown';
import { ExtendedImage } from './ImagePicker.js';
import { MARKED_OPTIONS, markdownExtensions } from './markdownExtensions.js';

let manager: MarkdownManager | undefined;

/** The addresses of the images that the Markdown editor shows for `markdown`. */
export function imagesInMarkdown(markdown: string): string[] {
  manager ??= new MarkdownManager({
    extensions: markdownExtensions(),
    markedOptions: MARKED_OPTIONS,
  });

  return imagesIn(manager.parse(markdown));
}

const imagesIn = ({ type, attrs, content = [] }: JSONContent): string[] => [
  ...(type === ExtendedImage.name && typeof attrs?.src === 'string'
    ? [attrs.src]
    : []),
  ...content.flatMap(imagesIn),
];
