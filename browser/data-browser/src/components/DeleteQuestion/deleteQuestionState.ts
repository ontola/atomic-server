/** What the assistant wants to delete, in the words of the person. */
export interface DeleteQuestion {
  /** How many resources, without what is in them. */
  count: number;
  /** The first few, by name. */
  items: DeleteQuestionItem[];
  /** How many of them cannot be restored after this, such as what is in the
   *  Trash already. */
  forGood: number;
}

export interface DeleteQuestionItem {
  subject: string;
  title: string;
  /** What is in it that goes along. */
  inside: number;
  /** There is more in it than was counted. */
  more: boolean;
  /** `inside` counts the rows of a table. */
  rows: boolean;
}

export type DeleteAnswer =
  | 'yes'
  | 'no'
  /** The assistant was stopped before the person answered. */
  | 'stopped'
  /** There is no page here that can ask it. */
  | 'nobody';

export interface AskedDelete {
  id: number;
  question: DeleteQuestion;
  answer: (answer: DeleteAnswer) => void;
}

type Listener = () => void;

const listeners = new Set<Listener>();
let queue: AskedDelete[] = [];
let ids = 0;

const changed = () => listeners.forEach(listener => listener());

/**
 * Asks the person whether the assistant may delete this. One question at a
 * time: a second one waits. Module level, like `shareDialogState.ts`, because
 * a chat goes on when its page is left; `DeleteQuestionHost` shows it wherever
 * the person is in the app. Where that is not mounted nobody can answer, and
 * nothing may be deleted.
 */
export function askToDelete(
  question: DeleteQuestion,
  signal?: AbortSignal,
): Promise<DeleteAnswer> {
  if (signal?.aborted) return Promise.resolve('stopped');
  if (listeners.size === 0) return Promise.resolve('nobody');

  return new Promise(resolve => {
    const answer = (given: DeleteAnswer) => {
      signal?.removeEventListener('abort', stop);
      queue = queue.filter(each => each !== asked);
      changed();
      resolve(given);
    };

    const stop = () => answer('stopped');
    const asked: AskedDelete = { id: ++ids, question, answer };

    signal?.addEventListener('abort', stop);
    queue = [...queue, asked];
    changed();
  });
}

export const currentDeleteQuestion = (): AskedDelete | undefined => queue[0];

/** For the one component that shows the questions. */
export function subscribeDeleteQuestion(listener: Listener): () => void {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
}
