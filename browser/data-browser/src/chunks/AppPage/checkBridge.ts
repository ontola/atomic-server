// @wc-ignore-file
import { datatypeFromUrl, validateDatatype } from '@tomic/lib';
import type { AtomicValue } from '@tomic/lib';
import { parseViewQuery } from '@helpers/extensions/viewQuery';
import { parseViewSearch } from '@helpers/extensions/viewSearch';
import {
  parseConfirm,
  parseForm,
  parseMenu,
  parsePickFile,
  parsePickResource,
  parsePoint,
  parseSubject,
  parseToast,
} from '@components/HostUI/hostUIRequests';
import { checkHost, type CheckedApp, type CheckHost } from './checkAnswers.js';
import type { HostRequest } from './hostStore';

export { CHECK_NO_DATA_MESSAGE } from './checkAnswers.js';
export type { CheckedApp } from './checkAnswers.js';

/**
 * Answers an app's requests during the automatic check, without a store.
 *
 * The check runs code nobody has read yet, so it gets no data and can change
 * nothing. `checkHost` is handed definitions (`readCheckedApp`, which is where
 * the line is drawn) and has nothing else it could read from: no store, no
 * agent, no network. Loading, rendering and pressing buttons still happen for
 * real, which is what the check is for.
 *
 * An app's first render asks where its rows live and which columns they have,
 * and then lists them. Those get true answers, and an empty list, as a new app
 * with no rows would see. A table that is not the app's, which its code names,
 * has rows made up from the definitions of its columns: never a real one, a
 * value of one, or how many there are. Writing those works as if the person had
 * said yes, which the report then says. What the app writes goes into a store of its own
 * that lives as long as the check, so saving and reading back work too, and
 * fail for the reasons they would fail for real. Anything else (another
 * resource, a file, another service) is refused, with a message that tells
 * "the check cannot do this" apart from "the app is broken".
 *
 * Nothing it asks of the page is shown to the person: a question gets an
 * answer, a menu or picker is dismissed.
 *
 * The answers are in a plain JS file, which the server's `app check` runs too.
 */
export function newCheckHost(
  known: CheckedApp,
  changed?: (subject: string) => void,
): CheckHost {
  const host = checkHost(known, {
    changed,
    validate: (datatype, value) =>
      validateDatatype(value as AtomicValue, datatypeFromUrl(datatype)),
  });

  return {
    ...host,
    answer(request) {
      try {
        ASKED_AS_FOR_REAL[request.op]?.(
          request as unknown as Record<string, unknown>,
        );
      } catch (e) {
        return { id: request.id, error: (e as Error).message };
      }

      return host.answer(request);
    },
  };
}

/** The real host's own reading of a request, which refuses a malformed one. */
const ASKED_AS_FOR_REAL: Partial<
  Record<HostRequest['op'], (args: Record<string, unknown>) => unknown>
> = {
  query: parseViewQuery,
  search: parseViewSearch,
  confirm: parseConfirm,
  toast: parseToast,
  menu: parseMenu,
  resourceMenu: args => [parseSubject(args), parsePoint(args.at)],
  share: parseSubject,
  openResource: parseSubject,
  pickResource: parsePickResource,
  pickFile: parsePickFile,
  form: parseForm,
};
