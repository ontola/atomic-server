/** Whether a drive may move to a server this device does not know yet. */
export interface DriveServerQuestion {
  drive: string;
  /** What this device calls the drive. */
  name?: string;
  agent: string;
  /** The server that the app is connected to. */
  current: string;
  /** The server that refuses the drive. Usually the same one. Without it, the
   * drive is just not on this device. */
  refusedBy?: string;
  /** Where the public record of the drive says it is. */
  found: string;
  /** Part of signing in, which looks for a drive that is not in view yet. */
  signingIn?: boolean;
}

export type DriveServerAnswer =
  | 'yes'
  | 'no'
  /** It is no longer about what the person is looking at. */
  | 'gone';

export interface AskedDriveServer {
  id: number;
  question: DriveServerQuestion;
  answer: (answer: DriveServerAnswer) => void;
}

type Listener = () => void;

const listeners = new Set<Listener>();
let asked: AskedDriveServer | undefined;
let ids = 0;

function show(next: AskedDriveServer | undefined): void {
  asked = next;
  listeners.forEach(listener => listener());
}

/**
 * Asks the person. Only about the drive in view or the one they sign in to, so
 * a later question takes the place of the one before. On the sign-in screens
 * the question about the drive in view waits. `signal` ends the question.
 */
export function askDriveServer(
  question: DriveServerQuestion,
  signal?: AbortSignal,
): Promise<DriveServerAnswer> {
  if (signal?.aborted) return Promise.resolve('gone');
  asked?.answer('gone');

  return new Promise(resolve => {
    const mine: AskedDriveServer = {
      id: ++ids,
      question,
      answer: given => {
        if (asked === mine) show(undefined);
        resolve(given);
      },
    };
    signal?.addEventListener('abort', () => mine.answer('gone'), {
      once: true,
    });
    show(mine);
  });
}

export const currentDriveServerQuestion = (): AskedDriveServer | undefined =>
  asked;

/** For the one component that shows the question. */
export function subscribeDriveServerQuestion(listener: Listener): () => void {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
}
