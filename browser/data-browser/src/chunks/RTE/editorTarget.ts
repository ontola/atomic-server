// @wc-ignore-file: node names, no UI text.
import {
  getMarkRange,
  getTextBetween,
  getTextSerializersFromSchema,
  type Editor,
  type Range,
} from '@tiptap/core';
import type { EditorState } from '@tiptap/pm/state';
import { taskOfItem } from '@tomic/resource-ui/chunks/RTE/assignableTaskItem';
import { docTaskHandlers } from './DocTasks/handlers';
import {
  ensureAssignableItem,
  startDocAssign,
} from './DocTasks/docTasksExtension';

/** What a right-click in a document is about: the selection, or the block
 *  with the cursor. */
export interface EditorTarget {
  hasSelection: boolean;
  /** One line per block, without markup. */
  text: string;
  /** The address of the link it is on. */
  href?: string;
  canLink: boolean;
  /** How many lines can become a task: those with text and without a task. */
  newTasks: number;
  /** The task of the line, when it is about one line that has one. */
  task?: string;
  /** Whether it is about one line that can be assigned. */
  canAssign: boolean;
}

interface Line {
  /** Where the text of the line starts. */
  start: number;
  /** The line is a checklist item with this task. */
  task?: string;
}

export function linkRange(state: EditorState): Range | undefined {
  const { $from, to } = state.selection;
  const range = getMarkRange($from, state.schema.marks.link);

  return range && to <= range.to ? range : undefined;
}

/** The selected lines that are, or can become, a checklist item. */
function selectedLines(state: EditorState): Line[] {
  const { from, to, empty } = state.selection;
  const lines: Line[] = [];
  const items = new Set<number>();

  state.doc.nodesBetween(from, to, (node, pos) => {
    if (node.type.name === 'table' || node.type.name === 'codeBlock')
      return false;
    if (!node.isTextblock) return true;

    const start = pos + 1;
    // A selection that only touches the edge of a line leaves it out.
    const isIn = empty || (from < start + node.content.size && to > start);
    if (!isIn || !node.textContent.trim()) return false;

    const $line = state.doc.resolve(pos);
    const item = $line.parent;
    const isItem = item.type.name === 'taskItem';
    // Paragraphs of one checklist item are one task.
    if (isItem && items.has($line.before())) return false;
    if (isItem) items.add($line.before());
    lines.push({ start, task: isItem ? taskOfItem(item) : undefined });

    return false;
  });

  return lines;
}

export function describeTarget(
  editor: Editor,
  isGone: (task: string) => boolean,
): EditorTarget {
  const { state } = editor;
  const { empty, from, to, $from } = state.selection;
  const link = linkRange(state);
  const lines = selectedLines(state).map(({ task }) =>
    task && !isGone(task) ? task : undefined,
  );

  return {
    hasSelection: !empty,
    text: getTextBetween(
      state.doc,
      empty ? { from: $from.start(), to: $from.end() } : { from, to },
      {
        blockSeparator: '\n',
        textSerializers: getTextSerializersFromSchema(state.schema),
      },
    )
      .replace(/\n\s*\n/g, '\n')
      .trim(),
    href:
      link &&
      state.doc.nodeAt(link.from)?.marks.find(mark => mark.type.name === 'link')
        ?.attrs.href,
    canLink: editor.can().toggleLink(),
    newTasks: lines.filter(task => !task).length,
    task: lines.length === 1 ? lines[0] : undefined,
    canAssign: lines.length === 1,
  };
}

/** Opens the Assign dialog for the one line it is about. */
export function assignLine(editor: Editor): void {
  const [line] = selectedLines(editor.state);
  if (!line) return;
  // The selection may start at the end of the line before.
  editor.commands.setTextSelection(line.start);
  startDocAssign(editor);
}

/** Every selected line without a task becomes one for `person`. */
export async function createTasks(
  editor: Editor,
  person: string,
  isGone: (task: string) => boolean,
): Promise<void> {
  const handlers = docTaskHandlers(editor);
  if (!handlers) return;

  // From the last line up, so making an item does not move the lines to come.
  const items = selectedLines(editor.state)
    .filter(({ task }) => !task || isGone(task))
    .reverse()
    .flatMap(({ start }) => {
      editor.commands.setTextSelection(start);

      return ensureAssignableItem(editor) ?? [];
    });

  for (const item of items.reverse()) {
    await handlers.assignTo(editor, item, person);
  }
}
