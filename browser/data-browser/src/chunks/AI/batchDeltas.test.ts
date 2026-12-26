import { expect, it } from 'vitest';
import type { UIMessageChunk } from 'ai';
import { batchDeltas } from './batchDeltas';

it('joins the parts of one text, and keeps the order of all else', async () => {
  const text = (id: string, delta: string): UIMessageChunk => ({
    type: 'text-delta',
    id,
    delta,
  });
  const thinks = (delta: string): UIMessageChunk => ({
    type: 'reasoning-delta',
    id: 'a',
    delta,
  });
  const input = (inputTextDelta: string): UIMessageChunk => ({
    type: 'tool-input-delta',
    toolCallId: 'a',
    inputTextDelta,
  });
  const source = new ReadableStream<UIMessageChunk>({
    start(controller) {
      for (const chunk of [
        { type: 'text-start', id: 'a' },
        text('a', '1'),
        text('a', '2'),
        text('b', '3'),
        thinks('4'),
        thinks('5'),
        input('6'),
        input('7'),
        { type: 'text-end', id: 'a' },
        text('c', '8'),
      ] as UIMessageChunk[])
        controller.enqueue(chunk);
      controller.close();
    },
  });

  expect(await Array.fromAsync(source.pipeThrough(batchDeltas()))).toEqual([
    { type: 'text-start', id: 'a' },
    text('a', '12'),
    text('b', '3'),
    thinks('45'),
    input('67'),
    { type: 'text-end', id: 'a' },
    text('c', '8'),
  ]);
});

it('does not wait for more to hand on what there is', async () => {
  const batched = batchDeltas(5);
  const writer = batched.writable.getWriter();
  const reader = batched.readable.getReader();
  void writer.write({ type: 'text-delta', id: 'a', delta: 'Hi' });

  expect((await reader.read()).value).toMatchObject({ delta: 'Hi' });
});
