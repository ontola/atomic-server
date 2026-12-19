import { Extension, getTextSerializersFromSchema } from '@tiptap/core';
import type { TextSerializer } from '@tiptap/core';
import { Slice, type Node as PMNode } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';

/**
 * Plain text for the clipboard (`text/plain`) and for dragging text out.
 *
 * TipTap's default puts `\n\n` before every block node it enters, so a list
 * (`ul > li > p`) gets four newlines between its items and before its first
 * one. This writes what a person would type instead: one line per list item
 * with a `- `, `1. ` or `- [ ] ` prefix, nested items indented, and one blank
 * line between other blocks. Empty paragraphs add nothing, so pasted text
 * never has runs of blank lines.
 */

type Serializers = Record<string, TextSerializer>;

const LIST_TYPES = new Set(['bulletList', 'orderedList', 'taskList']);
const INDENT = '  ';

const indent = (text: string) =>
  text
    .split('\n')
    .map(line => (line === '' ? line : INDENT + line))
    .join('\n');

/** Serialize the children of `parent` that overlap `from`–`to`. */
function serializeChildren(
  parent: PMNode,
  contentStart: number,
  from: number,
  to: number,
  serializers: Serializers,
  separator: string,
): string {
  const parts: string[] = [];

  parent.forEach((child, offset, index) => {
    const start = contentStart + offset;
    const end = start + child.nodeSize;

    if (end <= from || start >= to) {
      return;
    }

    const text = serializeNode(
      child,
      start,
      parent,
      index,
      from,
      to,
      serializers,
    );

    if (text !== '') {
      parts.push(text);
    }
  });

  return parts.join(separator);
}

function serializeInline(
  node: PMNode,
  pos: number,
  from: number,
  to: number,
  serializers: Serializers,
): string {
  let text = '';
  const contentStart = pos + 1;

  node.forEach((child, offset, index) => {
    const start = contentStart + offset;
    const end = start + child.nodeSize;

    if (end <= from || start >= to) {
      return;
    }

    const serializer = serializers[child.type.name];

    if (serializer) {
      text += serializer({
        node: child,
        pos: start,
        parent: node,
        index,
        range: { from, to },
      });
    } else if (child.isText) {
      text += (child.text ?? '').slice(
        Math.max(from, start) - start,
        to - start,
      );
    }
  });

  return text;
}

function serializeList(
  list: PMNode,
  pos: number,
  from: number,
  to: number,
  serializers: Serializers,
): string {
  const lines: string[] = [];
  const startNumber = Number(list.attrs.start ?? 1) || 1;

  list.forEach((item, offset, index) => {
    const itemPos = pos + 1 + offset;
    const end = itemPos + item.nodeSize;

    if (end <= from || itemPos >= to) {
      return;
    }

    const parts: string[] = [];
    item.forEach((child, childOffset, childIndex) => {
      const start = itemPos + 1 + childOffset;

      if (start + child.nodeSize <= from || start >= to) {
        return;
      }

      const text = serializeNode(
        child,
        start,
        item,
        childIndex,
        from,
        to,
        serializers,
      );

      if (text !== '') {
        parts.push(text);
      }
    });

    // A copy that starts inside this item's first line is a piece of text,
    // not a list item: leave the prefix off.
    const startsInsideItem = from > itemPos + 2;
    const [first = '', ...rest] = parts;

    if (startsInsideItem) {
      lines.push([first, ...rest.map(indent)].join('\n'));

      return;
    }

    let prefix = '- ';

    if (list.type.name === 'orderedList') {
      prefix = `${startNumber + index}. `;
    } else if (list.type.name === 'taskList') {
      prefix = item.attrs.checked ? '- [x] ' : '- [ ] ';
    }

    if (first === '' && rest.length === 0) {
      lines.push(prefix.trimEnd());

      return;
    }

    lines.push([prefix + first, ...rest.map(indent)].join('\n'));
  });

  return lines.join('\n');
}

function serializeNode(
  node: PMNode,
  pos: number,
  parent: PMNode,
  index: number,
  from: number,
  to: number,
  serializers: Serializers,
): string {
  const serializer = serializers[node.type.name];

  if (serializer) {
    return serializer({ node, pos, parent, index, range: { from, to } });
  }

  if (node.isTextblock) {
    return serializeInline(node, pos, from, to, serializers);
  }

  if (LIST_TYPES.has(node.type.name)) {
    return serializeList(node, pos, from, to, serializers);
  }

  if (node.type.name === 'tableRow') {
    return serializeChildren(node, pos + 1, from, to, serializers, '\t');
  }

  if (
    node.type.name === 'tableCell' ||
    node.type.name === 'tableHeader' ||
    node.type.name === 'listItem' ||
    node.type.name === 'taskItem'
  ) {
    return serializeChildren(node, pos + 1, from, to, serializers, '\n');
  }

  if (node.type.name === 'table') {
    return serializeChildren(node, pos + 1, from, to, serializers, '\n');
  }

  if (node.isLeaf) {
    return '';
  }

  return serializeChildren(node, pos + 1, from, to, serializers, '\n\n');
}

/** Plain text of `from`–`to` in `doc`, as described at the top of this file. */
export function documentRangeToPlainText(
  doc: PMNode,
  from: number,
  to: number,
  serializers: Serializers = {},
): string {
  return serializeChildren(doc, 0, from, to, serializers, '\n\n');
}

const isEmptyParagraph = (node: PMNode | null) =>
  !!node && node.type.name === 'paragraph' && node.content.size === 0;

/**
 * Drops empty paragraphs at the start and end of a copied slice. Select all
 * always ends in one (the trailing-node extension keeps an empty paragraph
 * at the end of the document), and pasted elsewhere it becomes a blank line.
 */
export function trimEmptyEdgeParagraphs(slice: Slice): Slice {
  let { content, openStart, openEnd } = slice;

  while (
    content.childCount > 1 &&
    openEnd <= 1 &&
    isEmptyParagraph(content.lastChild)
  ) {
    content = content.cut(0, content.size - content.lastChild!.nodeSize);
    openEnd = 0;
  }

  while (
    content.childCount > 1 &&
    openStart <= 1 &&
    isEmptyParagraph(content.firstChild)
  ) {
    content = content.cut(content.firstChild!.nodeSize);
    openStart = 0;
  }

  return content === slice.content
    ? slice
    : new Slice(content, openStart, openEnd);
}

export const PlainTextClipboard = Extension.create({
  name: 'plainTextClipboard',
  // Ahead of TipTap's own `clipboardTextSerializer` core extension: the first
  // plugin that defines the prop wins.
  priority: 1000,

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey('plainTextClipboard'),
        props: {
          transformCopied: slice => trimEmptyEdgeParagraphs(slice),
          clipboardTextSerializer: () => {
            const { state, schema } = this.editor;
            const serializers = getTextSerializersFromSchema(schema);

            return [...state.selection.ranges]
              .sort((a, b) => a.$from.pos - b.$from.pos)
              .map(({ $from, $to }) =>
                documentRangeToPlainText(
                  state.doc,
                  $from.pos,
                  $to.pos,
                  serializers,
                ),
              )
              .filter(text => text !== '')
              .join('\n');
          },
        },
      }),
    ];
  },
});
