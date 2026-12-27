import remarkGFM from 'remark-gfm';
import remarkMath from 'remark-math';
import { remarkDiff } from './MarkdownDiff.js';
import { remarkMention } from './MarkdownMention.js';

/** How `Markdown` reads a text, also for whoever has to know what it will show. */
export const REMARK_PLUGINS = [
  remarkGFM,
  remarkMath,
  remarkMention,
  remarkDiff,
];
