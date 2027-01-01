// @vitest-environment jsdom
// @wc-ignore-file
import { Editor } from '@tiptap/core';
import { expect, it } from 'vitest';
import { markdownExtensions } from './markdownExtensions.js';
import { imagesInMarkdown } from './markdownImages.js';

const A = 'https://example.com/a.png';

it.each([
  ['inline', `Look: ![a](${A} "title")`],
  ['alone', `![a](${A})`],
  ['by reference', `![a][b]\n\n[b]: ${A}`],
  ['by its own name', `![b]\n\n[b]: <${A}>`],
  ['in a link', `[![a](${A})](/b)`],
  ['in bold', `**![a](${A})**`],
  ['in a list', `- a\n- [ ] ![a](${A})`],
  ['in a quote', `> # ![a](${A})`],
  ['in a table', `|a|\n|-|\n|![a](${A})|`],
  ['in HTML', `<div>\n<IMG src='${A}'>\n</div>`],
  ['in one line of HTML', `<p>a <img src=${A}> b</p>`],
  ['in HTML in a text', `a <IMG src='${A}'> b`],
  ['in unclosed HTML', `<img src="${A}"`],
  ['with entities', '<img src="https&#58;//example&period;com/a.png">'],
  ['with entities in Markdown', '![a](https&#58;//example&period;com/a.png)'],
  ['without a scheme', '![a](//example.com/a.png)'],
  ['as code', `\`![a](${A})\`\n\n\`\`\`\n![a](${A})\n\`\`\``],
  ['escaped', `\\![a](${A})`],
  ['as a link', `[a](${A}) <${A}> ${A}`],
  ['in another element', `<video src="${A}"></video><style>a{}</style>`],
])('finds the images that the editor shows: %s', (_, markdown) => {
  const editor = new Editor({
    extensions: markdownExtensions(),
    content: markdown,
    contentType: 'markdown',
  });
  const shown: unknown[] = [];
  editor.state.doc.descendants(node => {
    if (node.type.name === 'image') shown.push(node.attrs.src);
  });
  editor.destroy();

  expect(shown.length).toBeLessThanOrEqual(1);
  expect(imagesInMarkdown(markdown)).toEqual(shown);
});
