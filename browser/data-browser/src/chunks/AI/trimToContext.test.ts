// @wc-ignore-file
import { generateText, stepCountIs, tool, type ToolSet } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { trimToContext, type Trimmed } from './trimToContext';

const CONTEXT = 65_536;
/** What the fake model counts for a character; ours is on the safe side. */
const TOKENS_PER_CHAR = 1 / 3.3;
const SYSTEM = `You build apps. ${'Rules. '.repeat(10_000)}`;
const QUESTION = 'Make me a chess app';

const source = (version: number) =>
  `// version ${version}\n${'const a = 1;\n'.repeat(900)}`;

const tools: ToolSet = {
  create_app: tool({
    inputSchema: z.object({ name: z.string(), columns: z.any() }),
    execute: async () => ({
      app: '#appSubject',
      data: '#tableSubject',
      columns: Object.fromEntries(
        Array.from({ length: 12 }, (_, i) => [
          `Column ${i}`,
          { property: `#column${i}Subject` },
        ]),
      ),
    }),
  }),
  update_app: tool({
    inputSchema: z.object({ app: z.string(), source: z.string() }),
    execute: async ({ app }) => ({ app, ran: 'ok', shows: 'x'.repeat(1200) }),
  }),
  sh: tool({
    inputSchema: z.object({ script: z.string() }),
    execute: async () => 'line of output\n'.repeat(600),
  }),
};

type Prompt = MockLanguageModelV3['doGenerateCalls'][number]['prompt'];

const sizeOf = (prompt: Prompt) =>
  JSON.stringify(prompt).length * TOKENS_PER_CHAR;

const usual = (turn: number): [string, object] =>
  turn % 3 === 0
    ? ['sh', { script: 'cat APP' }]
    : ['update_app', { app: '#appSubject', source: source(turn) }];

/** Calls an app into being and then works on it for `turns` steps. */
async function work(
  turns: number,
  context: number,
  {
    trimmed = new Map(),
    answer,
    calls = usual,
  }: { trimmed?: Trimmed; answer?: number; calls?: typeof usual } = {},
) {
  const usage = (tokens: number) => ({
    inputTokens: {
      total: Math.round(tokens),
      noCache: undefined,
      cacheRead: undefined,
      cacheWrite: undefined,
    },
    outputTokens: { total: 1, text: 1, reasoning: undefined },
  });
  let turn = 0;
  const model = new MockLanguageModelV3({
    doGenerate: async ({ prompt }) => {
      const [toolName, input] =
        turn === 0
          ? ['create_app', { name: 'Schaak', columns: 'x'.repeat(2000) }]
          : calls(turn);
      turn++;
      const done = turn > turns;

      return {
        content: done
          ? [{ type: 'text', text: 'Done' }]
          : [
              { type: 'reasoning', text: 'Hmm. '.repeat(200) },
              { type: 'text', text: `Step ${turn}` },
              {
                type: 'tool-call',
                toolCallId: `call-${turn}`,
                toolName: toolName as string,
                input: JSON.stringify(input),
              },
            ],
        finishReason: {
          unified: done ? 'stop' : 'tool-calls',
          raw: undefined,
        },
        usage: usage(sizeOf(prompt)),
        warnings: [],
      };
    },
  });
  const result = await generateText({
    model,
    system: SYSTEM,
    prompt: QUESTION,
    tools,
    stopWhen: stepCountIs(1000),
    prepareStep: await trimToContext(
      { context, answer },
      { system: SYSTEM, tools },
      trimmed,
    ),
  });

  return { result, prompts: model.doGenerateCalls.map(call => call.prompt) };
}

/** Of every tool call and every result, in order. */
const ids = (prompt: Prompt, type: 'tool-call' | 'tool-result') =>
  prompt.flatMap(({ content }) =>
    typeof content === 'string'
      ? []
      : content.flatMap(part => (part.type === type ? [part.toolCallId] : [])),
  );

describe('a long tool loop', () => {
  it('stays within the context, and keeps what matters', async () => {
    const { prompts, result } = await work(120, CONTEXT);
    expect(prompts).toHaveLength(121);

    for (const prompt of prompts) {
      expect(sizeOf(prompt)).toBeLessThan(CONTEXT * 0.9);
      // Every call has its result and the other way around.
      expect(ids(prompt, 'tool-call')).toEqual(ids(prompt, 'tool-result'));

      expect(prompt[0]).toMatchObject({ role: 'system', content: SYSTEM });
      expect(JSON.stringify(prompt[1])).toContain(QUESTION);
    }

    const last = JSON.stringify(prompts.at(-1));
    // What was made.
    expect(last).toContain('#appSubject');
    expect(last).toContain('#tableSubject');
    expect(last).toContain('#column11Subject');
    // The model's own words, and the latest version in full.
    expect(last).toContain('Step 2');
    expect(last).toContain(JSON.stringify(source(119)).slice(1, -1));
    // Of old code only the start, and never as something to go on with.
    const inputs = prompts
      .at(-1)!
      .flatMap(({ content }) =>
        typeof content === 'string'
          ? []
          : content.flatMap(part =>
              part.type === 'tool-call' && part.toolName === 'update_app'
                ? [(part.input as { source: unknown }).source]
                : [],
            ),
      );
    const short = inputs.filter(each => typeof each !== 'string');
    expect(short.length).toBeGreaterThan(0);
    expect(short[0]).toMatchObject({
      shortened_history: expect.stringMatching(/^\/\/ version/),
      characters_left_out: expect.any(Number),
    });
    expect(inputs.filter(each => typeof each === 'string').join()).not.toMatch(
      /left out/,
    );
    // What the chat gets is whole.
    expect(result.steps[1].toolCalls[0].input).toMatchObject({
      source: source(1),
    });
  });

  it('still says which scripts ran, as they may have added rows', async () => {
    const add = (turn: number) =>
      `create --name rij-${turn}. ${'x'.repeat(2000)}`;
    const { prompts } = await work(80, CONTEXT, {
      answer: 24_576,
      calls: turn => ['sh', { script: add(turn) }],
    });
    const last = prompts.at(-1)!;

    expect(sizeOf(last)).toBeLessThan(CONTEXT - 24_576);
    expect(ids(last, 'tool-call')).toHaveLength(80);
    for (let turn = 1; turn < 80; turn++)
      expect(JSON.stringify(last)).toContain(`rij-${turn}.`);
  });

  it('leaves the last step whole and the question in, however little room', async () => {
    const { prompts } = await work(12, 40_000, { answer: 15_000 });

    for (const [turn, prompt] of prompts.entries()) {
      const said = JSON.stringify(prompt);
      expect(said).toContain(QUESTION);
      if (turn > 1 && (turn - 1) % 3 !== 0)
        expect(said).toContain(JSON.stringify(source(turn - 1)).slice(1, -1));
    }
  });

  it('trims in big steps, so a local model can reuse what it read', async () => {
    const { prompts } = await work(60, CONTEXT);
    const changed = prompts.slice(1).filter((prompt, i) => {
      const before = JSON.stringify(prompts[i]).slice(0, -1);

      return !JSON.stringify(prompt).startsWith(before);
    });

    expect(changed.length).toBeGreaterThan(0);
    expect(changed.length).toBeLessThan(20);
  });

  it('is sent as it is while there is room', async () => {
    const { prompts } = await work(20, 1_000_000);

    expect(JSON.stringify(prompts.at(-1))).toContain(
      JSON.stringify(source(1)).slice(1, -1),
    );
  });

  it('keeps what was trimmed the same in the next reply', async () => {
    const trimmed: Trimmed = new Map();
    await work(60, CONTEXT, { trimmed });
    const before = new Map(trimmed);
    expect(before.size).toBeGreaterThan(0);
    await work(3, CONTEXT, { trimmed });

    expect(trimmed).toEqual(before);
  });
});
