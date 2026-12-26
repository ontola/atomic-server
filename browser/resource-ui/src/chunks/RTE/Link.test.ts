// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { Markdown } from '@tiptap/markdown';
import { Link } from './Link.js';

let editor: Editor | undefined;

afterEach(() => {
  editor?.destroy();
  editor = undefined;
});

/** The editor a Markdown field uses, reduced to what links need. */
function markdownEditor(content: string) {
  editor = new Editor({
    extensions: [
      StarterKit.configure({ link: false }),
      Markdown,
      // Configured again, as the Markdown editor does.
      Link.configure({ HTMLAttributes: { class: 'tiptap-link' } }),
    ],
    content,
    contentType: 'markdown',
  });

  return editor;
}

function linkHrefs(target: Editor): string[] {
  const hrefs: string[] = [];

  target.state.doc.descendants(node => {
    for (const mark of node.marks) {
      if (mark.type.name === 'link') hrefs.push(mark.attrs.href);
    }
  });

  return hrefs;
}

// A link from a Markdown text to another resource names it by its subject.
// TipTap's link extension only allows the schemes it knows, so such a link
// could not be made, and an existing one lost its target when edited.
describe('Link to a resource', () => {
  it.each(['atomic:abc123', 'did:ad:abc123'])(
    'keeps a Markdown link to %s',
    subject => {
      const target = markdownEditor(`See [the plan](${subject}).`);

      expect(linkHrefs(target)).toEqual([subject]);
      expect(target.getHTML()).toContain(`href="${subject}"`);
      expect(target.getMarkdown()).toContain(`[the plan](${subject})`);
    },
  );

  it.each(['atomic:abc123', 'did:ad:abc123'])('makes a link to %s', subject => {
    const target = markdownEditor('the plan');
    target.commands.selectAll();

    expect(target.commands.setLink({ href: subject })).toBe(true);
    expect(linkHrefs(target)).toEqual([subject]);
  });

  it('keeps a pasted Markdown link to a resource', () => {
    const target = markdownEditor('');
    target.commands.insertContent('[the plan](atomic:abc123)', {
      contentType: 'markdown',
    });

    expect(linkHrefs(target)).toEqual(['atomic:abc123']);
  });

  it('keeps a pasted HTML link to a resource', () => {
    const target = markdownEditor('');
    target.commands.insertContent('<a href="did:ad:abc123">the plan</a>');

    expect(linkHrefs(target)).toEqual(['did:ad:abc123']);
  });

  it('still refuses a link that would run code', () => {
    const target = markdownEditor('click');
    target.commands.selectAll();

    // eslint-disable-next-line no-script-url
    expect(target.commands.setLink({ href: 'javascript:alert(1)' })).toBe(
      false,
    );
    expect(linkHrefs(target)).toEqual([]);
  });
});
