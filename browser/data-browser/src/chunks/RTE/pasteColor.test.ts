// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { getSchema, generateJSON } from '@tiptap/core';
import { Node as PMNode } from '@tiptap/pm/model';
import { getDocumentCollaborationExtensions } from '@tomic/resource-ui/chunks/RTE/documentCollaborationExtensions';

const extensions = getDocumentCollaborationExtensions({} as never);
const schema = getSchema(extensions);

describe('pasted and stored text color', () => {
  it('drops inline color and background from pasted HTML', () => {
    const json = generateJSON(
      '<p><span style="color: #000; background-color: yellow">hi</span></p>',
      extensions,
    );
    expect(JSON.stringify(json)).not.toMatch(/#000|yellow|color/i);
  });

  it('ignores a color stored by older documents', () => {
    const node = PMNode.fromJSON(schema, {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'text',
              text: 'hi',
              marks: [{ type: 'textStyle', attrs: { color: '#000' } }],
            },
          ],
        },
      ],
    });
    node.check();
    expect(JSON.stringify(node.toJSON())).not.toContain('#000');
  });
});
