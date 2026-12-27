// @wc-ignore-file
import type { Extensions } from '@tiptap/core';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { TableKit } from '@tiptap/extension-table';
import { Typography } from '@tiptap/extension-typography';
import { Markdown } from '@tiptap/markdown';
import { StarterKit } from '@tiptap/starter-kit';
import { ExtendedImage } from './ImagePicker.js';
import { Link } from './Link.js';

export const MARKED_OPTIONS = { gfm: true };

/** What the Markdown editor makes of a text. */
export const markdownExtensions = (): Extensions => [
  StarterKit.configure({
    link: false,
  }),
  Markdown.configure({
    markedOptions: MARKED_OPTIONS,
  }),
  Typography,
  TableKit,
  Link.configure({
    HTMLAttributes: {
      class: 'tiptap-link',
      rel: 'noopener noreferrer',
      target: '_blank',
    },
  }),
  TaskList,
  TaskItem.configure({
    nested: true,
  }),
  ExtendedImage.configure({
    HTMLAttributes: {
      class: 'tiptap-image',
    },
    markdownCompatible: true,
  }),
];
