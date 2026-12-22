// The title bar behaviour a Windows window loses with its native one.

// Same idea as Tauri's own drag regions: a control keeps its click.
const CONTROLS =
  'a, button, input, select, textarea, label, summary, iframe, [role], [contenteditable]:not([contenteditable="false"]), [tabindex]:not([tabindex="-1"])';

/**
 * Whether pressing the mouse here should move the window: anywhere in the top
 * strip that is not a control. A modal dialog covers the strip with its
 * backdrop, whose events go to the dialog element itself.
 */
export function isTitleBarPress(event: MouseEvent, height: number): boolean {
  if (event.button !== 0 || event.clientY >= height) return false;
  if (!(event.target instanceof Element)) return false;
  if (event.target.matches('dialog')) return true;

  return (
    !event.target.closest(CONTROLS) &&
    getComputedStyle(event.target).cursor !== 'pointer'
  );
}

/** Ctrl+[ and Ctrl+], which the menu bar handles on the other platforms. */
export function historyStep(event: KeyboardEvent): -1 | 1 | undefined {
  if (event.defaultPrevented || !event.ctrlKey) return undefined;
  if (event.altKey || event.shiftKey || event.metaKey) return undefined;
  if (event.key === '[') return -1;
  if (event.key === ']') return 1;

  return undefined;
}

/** Ctrl+R and F5, which the View menu handles on the other platforms. Handled
 *  here so reload does not depend on WebView2's own browser shortcuts. */
export function isReloadKey(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.altKey || event.metaKey) return false;
  if (event.key === 'F5') return !event.ctrlKey && !event.shiftKey;

  return event.ctrlKey && !event.shiftKey && event.key.toLowerCase() === 'r';
}
