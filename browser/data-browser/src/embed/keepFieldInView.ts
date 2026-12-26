/**
 * The app makes the page smaller when the keyboard comes up. On a phone held
 * sideways little is left, and the field that was tapped can end up below it:
 * scroll it back into view. (Not a document's editor: that follows its caret.)
 */
export function keepFieldInView(): void {
  let height = window.innerHeight;

  window.addEventListener('resize', () => {
    const shrunk = window.innerHeight < height;
    height = window.innerHeight;
    const field = document.activeElement;

    if (
      shrunk &&
      (field instanceof HTMLInputElement ||
        field instanceof HTMLTextAreaElement)
    ) {
      field.scrollIntoView({ block: 'nearest' });
    }
  });
}
