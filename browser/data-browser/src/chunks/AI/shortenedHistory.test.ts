// @wc-ignore-file
import { generateText, stepCountIs, tool, type ToolSet } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { leftOut, refuseShortened } from './shortenedHistory';

const ran = vi.fn(async () => 'done');
const text = z.string();
/** The tools that take code or text, by what they take. */
const tools: ToolSet = {
  sh: tool({ inputSchema: z.object({ script: text }), execute: ran }),
  run_code: tool({ inputSchema: z.object({ code: text }), execute: ran }),
  create_app: tool({ inputSchema: z.object({ source: text }), execute: ran }),
  update_app: tool({
    inputSchema: z.object({
      app: text,
      source: text.optional(),
      edits: z.array(z.object({ old: text, new: text })).optional(),
    }),
    execute: ran,
  }),
};

/** What the model hears after it called `toolName` with `input`. */
async function call(toolName: string, input: object) {
  let step = 0;
  const { steps } = await generateText({
    model: new MockLanguageModelV3({
      doGenerate: async () => ({
        content:
          step++ === 0
            ? [
                {
                  type: 'tool-call',
                  toolCallId: 'a',
                  toolName,
                  input: JSON.stringify(input),
                },
              ]
            : [{ type: 'text', text: 'Klaar' }],
        finishReason: { unified: 'stop', raw: undefined },
        usage: {
          inputTokens: {
            total: 1,
            noCache: undefined,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: { total: 1, text: 1, reasoning: undefined },
        },
        warnings: [],
      }),
    }),
    prompt: 'Maak een app',
    tools: refuseShortened(tools),
    stopWhen: stepCountIs(2),
  });

  return JSON.stringify(steps[0].content.at(-1), (_, value) =>
    value instanceof Error ? value.message : value,
  );
}

const cut = `const a = 1; ${leftOut(69, 'read the current source')}`;
const whole = { shortened_history: 'const a', characters_left_out: 69 };

describe('a note of the shortened history', () => {
  it.each([
    ['sh', { script: cut }],
    ['sh', { script: whole }],
    ['run_code', { code: cut }],
    ['run_code', { code: whole }],
    ['create_app', { source: cut }],
    ['create_app', { source: whole }],
    ['update_app', { app: 'x', source: cut }],
    ['update_app', { app: 'x', source: whole }],
    ['update_app', { app: 'x', source: JSON.stringify(whole) }],
    ['update_app', { app: 'x', edits: [{ old: 'a', new: cut }] }],
    ['update_app', { app: 'x', edits: [{ old: cut, new: 'a' }] }],
    ['update_app', { app: 'x', edits: whole }],
  ])('is refused by %s: %j', async (name, input) => {
    ran.mockClear();
    const heard = await call(name, input);

    expect(ran).not.toHaveBeenCalled();
    expect(heard).toContain('Nothing was done');
    expect(heard).toContain('plugin-source');
  });

  it('leaves every other call alone', async () => {
    ran.mockClear();
    expect(await call('sh', { script: 'echo "3 characters left"' })).toContain(
      'done',
    );
    expect(ran).toHaveBeenCalledOnce();
    // What was wrong stays wrong, in the words of the schema.
    expect(await call('sh', { script: 1 })).toContain('expected string');
    expect(ran).toHaveBeenCalledOnce();
  });
});
