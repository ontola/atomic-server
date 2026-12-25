// @wc-ignore-file
/**
 * What an app is told while it is being checked: no data, and nothing it can
 * change. Plain JS without imports, because two hosts run this file: the
 * app's own check (`checkBridge.ts`, which has the reasons) and the server's
 * (`app check`, `plugin-runtime/src/check.js`).
 */

/** Refusals say this, so a verdict can tell them from a fault in the app. */
export const CHECK_NO_DATA_MESSAGE =
  'Not available while the app is being checked: the check runs without access to data.';

/** The reply to one request of the app's store. See `checkBridge.ts`. */
export function answerWithoutData(request, { app, table }) {
  const result = value => ({ id: request.id, result: value });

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
          .filter(subject => typeof subject === 'string')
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
