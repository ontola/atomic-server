export function checkForm(options: {
  /** Asks the host of the check. */
  send: (op: string, payload: Record<string, unknown>) => Promise<unknown>;
  /** Fills in examples and saves, without showing anything. */
  fillsIn: boolean;
}): (args: Record<string, unknown>) => Promise<string | null>;
