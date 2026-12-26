import type { AtomicUIMessage } from './types';

const LEAST_MS = 1000;
const MOST_MS = 30_000;
/** Every save writes the whole message, and the chat keeps its history. */
const CHARS_PER_SECOND = 10_000;

/**
 * Saves a reply while it is being written, so that a reload does not lose it:
 * each second, and less often the longer it gets. Returns what stops it.
 */
export function saveProgress(
  latest: () => AtomicUIMessage | undefined,
  save: (message: AtomicUIMessage) => unknown,
): () => void {
  let lastSaved = '';
  let timer: ReturnType<typeof setTimeout>;

  const plan = () => {
    const wait = (lastSaved.length / CHARS_PER_SECOND) * 1000;
    timer = setTimeout(
      () => {
        const message = latest();

        if (message?.role === 'assistant' && message.parts.length > 0) {
          const fingerprint = JSON.stringify(message);

          if (fingerprint !== lastSaved) {
            lastSaved = fingerprint;
            void save(structuredClone(message));
          }
        }

        plan();
      },
      Math.min(MOST_MS, Math.max(LEAST_MS, wait)),
    );
  };

  plan();

  return () => clearTimeout(timer);
}
