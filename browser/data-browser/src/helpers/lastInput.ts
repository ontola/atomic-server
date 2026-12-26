/** What the person used last. A script can focus an element long after the
 * press that led to it, and the browser then shows a focus ring for a click. */
let last: 'pointer' | 'keyboard' = 'keyboard';

if (typeof window !== 'undefined') {
  window.addEventListener('pointerdown', () => (last = 'pointer'), true);
  window.addEventListener('keydown', () => (last = 'keyboard'), true);
}

export const lastInputWasPointer = (): boolean => last === 'pointer';
