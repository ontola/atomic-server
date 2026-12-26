// @wc-ignore-file
import type { AppVerdict } from './appCheck';

/** `.set()` alone keeps nothing, and says nothing. */
export const unsavedNote = (what: string[]) =>
  `Set with .set() and not saved: ${what.join(', ')}. That is right for a form that is still open or was cancelled. Otherwise the change is lost: call \`await row.save()\`.`;

/** What a model has to know about rows that nobody typed. */
export const madeUpNote = (tables: string[]) =>
  `The rows of ${tables.map(name => `"${name}"`).join(', ')} are made up here, from the columns alone ("Example 1", 1, a date). The user's rows are other ones: do not tell the user what these show, and do not write code for them.`;

/**
 * Turns the result of running an app into something a model will act on.
 *
 * Worded as an instruction rather than a status, because "ok: false" in a tool
 * result reads as information and gets narrated to the user as success anyway.
 * The point of checking is that the model fixes it before saying it is done.
 * And "ok" says no more than what was seen: a model that reads it as "it
 * works" does not look at the request again.
 */
export function appCheckReport(
  check: AppVerdict,
): Record<string, string | string[]> {
  const madeUp: Record<string, string> = check.madeUp
    ? { madeUp: madeUpNote(check.madeUp) }
    : {};

  if (check.verdict === 'unknown') {
    return { ran: 'unknown', note: check.message, ...madeUp };
  }

  const notPressed = [
    ...(check.hidden?.length
      ? [`Never shown: ${check.hidden.join(', ')}.`]
      : []),
    ...(check.disabled?.length
      ? [`Always disabled: ${check.disabled.join(', ')}.`]
      : []),
  ];

  const seen = {
    ...(check.shows ? { shows: check.shows } : {}),
    ...(check.said?.length ? { said: check.said } : {}),
    ...madeUp,
    ...(check.unsaved?.length ? { notSaved: unsavedNote(check.unsaved) } : {}),
    ...(check.style ? { style: check.style } : {}),
    ...(notPressed.length
      ? {
          notPressed: `${notPressed.join(' ')} That may be right: use try_app to do what makes them available, and press them.`,
        }
      : {}),
    ...(check.unsure?.length
      ? {
          couldNotTell: [
            ...check.unsure,
            'The check has no data, files or other services, so this need not be a fault in the code.',
          ],
        }
      : {}),
  };

  if (check.verdict === 'broken') {
    return {
      ran: 'failed',
      error: check.message,
      ...(check.stack ? { stack: check.stack } : {}),
      ...seen,
      mustFix: `The app you just wrote does NOT work: this is what it threw ${check.pressed === undefined ? 'when opened' : 'when it was used'}. Fix it with \`edits\` in update_app and let it be checked again. Do not tell the user the app is ready until it runs.`,
    };
  }

  if (check.children === 0) {
    return {
      ran: 'blank',
      mustFix:
        'The app ran without throwing but drew nothing, so the user sees an empty panel. An app with no rows yet still needs to render its heading and a way to add the first one. Fix it with update_app.',
    };
  }

  return {
    ran: 'ok',
    checked: `It opened${check.pressed ? `, and pressing ${check.pressed === 1 ? 'its button' : `${check.pressed} buttons`} once threw nothing${check.left ? ` (${check.left} more not pressed)` : ''}` : '; no button was pressed'}. That says little: now do the main thing the user asked with try_app.`,
    ...seen,
  };
}
