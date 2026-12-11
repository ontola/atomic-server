// @wc-ignore-file
import type { HostReply, HostRequest } from './hostStore';

/**
 * What a request for data is answered with while an app is being checked.
 * `AppVerifierContext` looks for it to tell "the app needs data to open" apart
 * from "the app is broken".
 */
export const CHECK_NO_DATA_MESSAGE =
  'Not available while the app is being checked: the check runs without access to data.';

/**
 * Answers an app's request during the automatic check, without a store.
 *
 * The check runs code nobody has read yet, so it gets no data and can change
 * nothing: this function is handed the request and two subjects, and nothing it
 * could read from. Loading and rendering still happen for real, which is what
 * the check is for.
 *
 * An app's first render usually asks where its rows live and then lists them.
 * Refusing those would make every working app fail the check, so the questions
 * with a list for an answer get an empty list, as a new app with no rows would
 * see. A request for one resource, a file, another service or any write is
 * refused.
 */
export function answerWithoutData(
  request: HostRequest,
  { app, table }: { app: string; table?: string },
): HostReply {
  const result = (value: unknown): HostReply => ({
    id: request.id,
    result: value,
  });

  switch (request.op) {
    case 'app':
      return result(app);

    case 'context':
      return result({ subject: table ?? app });

    // Where rows would go. No row class: reading it means reading the table.
    case 'data':
      return result({ table: table ?? app });

    case 'environment':
      return result({ locale: 'en', placement: table ? 'tab' : 'page' });

    case 'getPreferences':
      return result({});

    case 'query':
    case 'search':
    case 'proxyConnections':
      return result([]);

    case 'getMany':
      return result(
        (Array.isArray(request.subjects) ? request.subjects : [])
          .filter((subject): subject is string => typeof subject === 'string')
          .map(subject => ({ subject, error: CHECK_NO_DATA_MESSAGE })),
      );

    // Nothing is watched, so nothing is ever reported.
    case 'subscribe':
    case 'unsubscribe':
      return result(true);

    // Shown to nobody: the frame is off-screen.
    case 'toast':
      return result(true);

    default:
      return { id: request.id, error: CHECK_NO_DATA_MESSAGE };
  }
}
