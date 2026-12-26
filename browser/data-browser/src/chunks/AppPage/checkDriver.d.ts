import type { checkClock } from './checkClock.js';

export function driveCheck(frame: {
  listen: (listener: (message: unknown) => void) => void;
  post: (message: unknown) => void;
  /** Whether the app still waits for an answer from the host. */
  isWaiting: () => boolean;
  clock: ReturnType<typeof checkClock>;
  /** Calls back when the app sets a value on a resource. `changed` has the
   *  properties of it that wait for a `save`. */
  onStaged?: (
    listener: (changed: Set<string>, property: string, title: string) => void,
  ) => void;
  /** What a column is called. */
  nameOf?: (property: string) => string;
}): void;
