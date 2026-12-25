/**
 * Module-level switch for the Assign dialog, like `shareDialogState.ts`: the
 * "Assign…" action (menu, Cmd+J) opens it without importing the React tree.
 * `AssignDialogHost` is the one listener, mounted once in the app chrome.
 */

/** Assigns the picked agent, in place of the default. */
export type AssignWith = (agent: string) => Promise<void>;

export interface AssignRequest {
  subject: string;
  assign?: AssignWith;
  /** My tasks transfers only the current person's assignment. */
  replace?: string;
  drive?: string;
}

type Listener = (request: AssignRequest) => void;

const listeners = new Set<Listener>();
let saving = 0;

/** Whether a pick is still being saved: the dialog closes before that. */
export function assignSaving(): boolean {
  return saving > 0;
}

export async function whileAssignSaving(save: () => Promise<void>) {
  saving++;

  try {
    await save();
  } finally {
    saving--;
  }
}

/**
 * Opens the agent picker that assigns someone to `subject`. With `assign`,
 * that does the assigning (a document's checklist item, whose task does not
 * exist yet); `subject` then only says whose drive's people to offer.
 */
export function openAssignDialog(subject: string, assign?: AssignWith): void {
  listeners.forEach(listener => listener({ subject, assign }));
}

export function openReassignDialog(
  subject: string,
  me: string,
  drive?: string,
): void {
  listeners.forEach(listener => listener({ subject, replace: me, drive }));
}

export function subscribeAssignDialog(listener: Listener): () => void {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
}
