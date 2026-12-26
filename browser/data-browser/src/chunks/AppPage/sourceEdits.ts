// @wc-ignore-file

/** Replaces `old`, which has to be in the source exactly once. */
export interface SourceEdit {
  old: string;
  new: string;
}

/**
 * A source with `edits` applied in order, each on the result of the one before
 * it. Throws, naming the edit, when one does not fit: then none of them count.
 */
export function applySourceEdits(source: string, edits: SourceEdit[]): string {
  return edits.reduce((text, edit, index) => {
    const at = edit.old === '' ? -1 : text.indexOf(edit.old);
    const again = at < 0 ? -1 : text.indexOf(edit.old, at + 1);

    if (at < 0 || again >= 0) {
      const which = `Edit ${index + 1} of ${edits.length} (${JSON.stringify(edit.old.slice(0, 80))})`;
      const why =
        edit.old === ''
          ? 'has an empty `old`'
          : at < 0
            ? 'is not in the source: copy `old` exactly, with its spaces and line breaks'
            : 'is in the source more than once: add the lines around it to `old`';

      throw new Error(`${which} ${why}. Nothing was changed.`);
    }

    return text.slice(0, at) + edit.new + text.slice(at + edit.old.length);
  }, source);
}
