// @wc-ignore-file
/**
 * Answers an app's request during the automatic check, without a store.
 *
 * The check runs code nobody has read yet, so it gets no data and can change
 * nothing: `answerWithoutData` is handed the request and two subjects, and
 * nothing it could read from. Loading and rendering still happen for real,
 * which is what the check is for.
 *
 * An app's first render usually asks where its rows live and then lists them.
 * Refusing those would make every working app fail the check, so the questions
 * with a list for an answer get an empty list, as a new app with no rows would
 * see. A request for one resource, a file, another service or any write is
 * refused, with a message `AppVerifierContext` looks for to tell "the app
 * needs data to open" apart from "the app is broken".
 *
 * The answers are in a plain JS file, which the server's `app check` runs too.
 */
export { answerWithoutData, CHECK_NO_DATA_MESSAGE } from './checkAnswers.js';
