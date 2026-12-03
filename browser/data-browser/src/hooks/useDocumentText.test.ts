import { describe, expect, it } from 'vitest';
import { extractTextFromNode } from './useDocumentText';

describe('extractTextFromNode', () => {
  it('separates list items', () => {
    const doc = {
      nodeName: 'doc',
      children: [
        {
          nodeName: 'bulletList',
          children: [
            {
              nodeName: 'listItem',
              children: [{ nodeName: 'paragraph', children: ['punt een'] }],
            },
            {
              nodeName: 'listItem',
              children: [{ nodeName: 'paragraph', children: ['punt twee'] }],
            },
          ],
        },
      ],
    };

    expect(extractTextFromNode(doc)).toBe('punt een punt twee');
  });
});
