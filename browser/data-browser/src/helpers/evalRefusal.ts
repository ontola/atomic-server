// @wc-ignore-file
/** What a model is told when its code makes code from text. The browser only
 *  says that a security policy was violated, which reads as our mistake. */
export const NO_EVAL =
  'eval and new Function do not work here: write the code itself, not a text that is run as code.';

/** The refusal of `eval` and `new Function` in Chrome, Firefox and Safari. */
export const isEvalRefusal = (message: string) =>
  /evaluat\w+ a string as javascript|unsafe-eval|call to (eval|function)\(\)/i.test(
    message,
  );
