// @wc-ignore-file
import { tryExpandRef } from '@tomic/react';

/** Replaces `old`, which has to be in the source exactly once. */
export interface SourceEdit {
  old: string;
  new: string;
}

/**
 * App code with the short refs in it written out as subjects.
 *
 * A model gets those refs from tools and copies them into its code, where
 * nothing knows them. Only a whole text in quotes that was given out as a ref
 * counts, so a colour such as "#a1b2c3d4" stays what it is.
 */
export function writeOutRefs(code: string): string {
  return code.replace(
    /(["'`])(#[\w-]{8,})\1/g,
    (text, quote: string, ref: string) => {
      const subject = tryExpandRef(ref);

      return subject ? `${quote}${subject}${quote}` : text;
    },
  );
}

/**
 * A source with `edits` applied in order, each on the result of the one before
 * it. Throws, naming the edit, when one does not fit: then none of them count.
 * Short refs are written out on both sides, so `old` fits however it was read.
 */
export function applySourceEdits(source: string, edits: SourceEdit[]): string {
  return edits.reduce((text, edit, index) => {
    const old = writeOutRefs(edit.old);
    const at = old === '' ? -1 : text.indexOf(old);
    const again = at < 0 ? -1 : text.indexOf(old, at + 1);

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

    return (
      text.slice(0, at) + writeOutRefs(edit.new) + text.slice(at + old.length)
    );
  }, writeOutRefs(source));
}
