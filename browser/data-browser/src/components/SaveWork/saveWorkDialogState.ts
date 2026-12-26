/**
 * Module-level switch for the Save dialog, like `shareDialogState.ts`: the
 * Getting started card and the sidebar's guest row open it without importing
 * each other. `SaveWorkDialogHost` is the one listener, mounted in the chrome.
 */

/** Why it opens: to save a guest's work, or to sign in to the account. */
export type SaveWorkIntent = 'save' | 'sign-in';

/**
 * What came of signing the account in with the identity this app holds, before
 * the form shows. `unlinked` is the service's own verified answer;
 * `unavailable` means it gave none, which says nothing about the account.
 */
export type HeldIdentity = 'unlinked' | 'unavailable';

const listeners = new Set<(intent: SaveWorkIntent) => void>();

export function openSaveWorkDialog(intent?: SaveWorkIntent): void {
  // Also passed straight as a click handler, which hands it the event.
  const why = intent === 'sign-in' ? 'sign-in' : 'save';
  listeners.forEach(listener => listener(why));
}

export function subscribeSaveWorkDialog(
  listener: (intent: SaveWorkIntent) => void,
): () => void {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
}
