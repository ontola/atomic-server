// What a model reads, not a person: a translated text would be missing in the
// app until the catalogs have it, and then come in the person's language.
// @wc-ignore-file

/**
 * What a model is told that ended its answer after only thinking. A small one
 * can write a whole app in its thoughts, and stop there: nobody sees that, and
 * the reply looked finished with nothing in it.
 */
export const ONLY_THOUGHT =
  'You stopped after thinking: no answer and no tool call arrived, and your thoughts are not kept. Go on with the task now, or if it is done, say so to the user. Think briefly, and write code only in the tool call itself.';

/** What a model is told when Ollama broke off its answer. Asked the same again,
 *  it tends to write the same again. */
export const brokenOff = (error: string) =>
  `Your last answer broke off and was not kept: the tool call in it could not be read (${error}). Nothing was done. Write that tool call again, whole, and close everything you open. Is it a long one? Then give the optional parts, like example rows and views, in a call of their own afterwards.`;
