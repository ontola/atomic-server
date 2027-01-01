import { expect, it } from 'vitest';
import { streamedBlocks } from './streamedBlocks';

const paragraph = `${'word '.repeat(100)}\n\n`;

it('keeps the blocks before the last one as they are', () => {
  const text = paragraph.repeat(30);
  const all = streamedBlocks(text);
  expect(all.length).toBeGreaterThan(2);
  expect(all.join('')).toBe(text);

  for (let length = 0; length < text.length; length += 97) {
    const now = streamedBlocks(text.slice(0, length));
    expect(now.slice(0, -1)).toEqual(all.slice(0, now.length - 1));
  }
});

it('leaves a short text, a list item and code with blank lines whole', () => {
  expect(streamedBlocks('Hi\n\nthere')).toEqual(['Hi\n\nthere']);
  const code = `${paragraph.repeat(7)}\`\`\`js\n${'a();\n\n'.repeat(900)}\`\`\`\n`;
  expect(streamedBlocks(code)).toEqual([code]);
  const item = `- ${`${paragraph}  `.repeat(9)}more of it\n`;
  expect(streamedBlocks(item)).toEqual([item]);
});

it('goes on with code as code when it is very long', () => {
  const blocks = streamedBlocks(`\`\`\`js\n${'a();\n'.repeat(9000)}`);
  expect(blocks).toHaveLength(3);
  expect(blocks.every(each => each.startsWith('```'))).toBe(true);
});
