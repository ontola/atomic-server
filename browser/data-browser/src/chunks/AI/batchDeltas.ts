// @wc-ignore-file
import type { UIMessageChunk } from 'ai';

type Delta = Extract<
  UIMessageChunk,
  { type: 'text-delta' | 'reasoning-delta' | 'tool-input-delta' }
>;

const isDelta = (chunk: UIMessageChunk): chunk is Delta =>
  chunk.type === 'text-delta' ||
  chunk.type === 'reasoning-delta' ||
  chunk.type === 'tool-input-delta';

const idOf = (chunk: Delta) => ('id' in chunk ? chunk.id : chunk.toolCallId);

/** Both in one, when they add to the same text. */
function joined(a: Delta, b: Delta): Delta | undefined {
  if (a.type !== b.type || idOf(a) !== idOf(b)) return undefined;

  return a.type === 'tool-input-delta' || b.type === 'tool-input-delta'
    ? ({
        ...a,
        inputTextDelta:
          (a as { inputTextDelta: string }).inputTextDelta +
          (b as { inputTextDelta: string }).inputTextDelta,
      } as Delta)
    : { ...a, delta: a.delta + b.delta };
}

/**
 * Hands on the text of a reply a few times a second. A model sends a word at
 * a time, and for each the chat copies the whole message and draws itself.
 */
export function batchDeltas(everyMs = 100) {
  let held: Delta | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  return new TransformStream<UIMessageChunk, UIMessageChunk>({
    transform(chunk, controller) {
      const release = () => {
        clearTimeout(timer);
        timer = undefined;
        if (held) controller.enqueue(held);
        held = undefined;
      };

      if (!isDelta(chunk)) {
        release();
        controller.enqueue(chunk);

        return;
      }

      const both = held && joined(held, chunk);
      if (!both) release();
      held = both ?? chunk;
      timer ??= setTimeout(release, everyMs);
    },
    flush(controller) {
      clearTimeout(timer);
      if (held) controller.enqueue(held);
    },
    cancel: () => clearTimeout(timer),
  } as Transformer<UIMessageChunk, UIMessageChunk>);
}
