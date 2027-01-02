// @wc-ignore-file
import { tool, type ToolSet, type UIMessageChunk } from 'ai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AIProvider } from '@components/AI/aiContstants';
import { ClientOnlyTransport } from './ClientOnlyTransport';
import type { AtomicUIMessage } from './types';

afterEach(() => vi.unstubAllGlobals());

it('answers a voice task with Ollama when that is the chosen provider', async () => {
  const urls: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    urls.push(String(input));

    return Response.json({
      model: 'qwen:test',
      created_at: '2026-01-01T00:00:00Z',
      message: { role: 'assistant', content: 'Done' },
      done: true,
      done_reason: 'stop',
    });
  });

  const transport = new ClientOnlyTransport(
    {
      ollamaURL: 'http://localhost:11434',
      model: { id: 'qwen:test', provider: AIProvider.Ollama },
      selectedAgent: { systemPrompt: '' },
      tools: {},
      addContextToMessages: async (given: unknown) => given,
    } as unknown as ConstructorParameters<typeof ClientOnlyTransport>[0],
    () => 'id',
    async prompt => prompt,
  );

  const answer = await transport.runLiveTask(
    [{ id: '1', role: 'user', parts: [{ type: 'text', text: 'Hi' }] }],
    new AbortController().signal,
  );

  expect(answer).toBe('Done');
  expect(urls).toEqual([
    // How much context the model gets.
    'http://localhost:11434/api/show',
    'http://localhost:11434/api/chat',
  ]);
});

describe('Ollama in a chat', () => {
  let port = 20_000;
  type Line = Record<string, unknown>;
  const says = (message: object): Line => ({
    model: 'qwen:test',
    created_at: '2026-01-01T00:00:00Z',
    message: { role: 'assistant', content: '', ...message },
    done: false,
  });
  const done: Line = {
    ...says({}),
    done: true,
    done_reason: 'stop',
    eval_count: 1,
  };
  const calls = (name: string, args: object) =>
    says({ tool_calls: [{ function: { name, arguments: args } }] });
  const BROKEN: Line = {
    error: 'XML syntax error on line 15: unexpected EOF',
  };

  /** Runs a reply for which Ollama answers these lines, a list per step. */
  async function reply(
    answers: Line[][],
    tools: ToolSet = {},
    { show = {}, ...more }: Record<string, unknown> = {},
    messages: AtomicUIMessage[] = [
      { id: '1', role: 'user', parts: [{ type: 'text', text: 'Hi' }] },
    ],
  ) {
    const bodies: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (String(url).endsWith('/api/show')) return Response.json(show);
      const lines = answers[bodies.length] ?? [done];
      bodies.push(String(init.body));

      const prompt_eval_count = Math.round(String(init.body).length / 3.3);

      return new Response(
        lines
          .map(line => (line.done ? { ...line, prompt_eval_count } : line))
          .map(line => `${JSON.stringify(line)}\n`)
          .join(''),
      );
    });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const transport = new ClientOnlyTransport(
      {
        // Asked once per model, so each test has its own.
        ollamaURL: `http://localhost:${++port}`,
        model: { id: 'qwen:test', provider: AIProvider.Ollama },
        selectedAgent: { systemPrompt: '' },
        tools,
        addContextToMessages: async (given: unknown) => given,
        ...more,
      } as unknown as ConstructorParameters<typeof ClientOnlyTransport>[0],
      () => 'id',
      async prompt => prompt,
    );
    const stream = await transport.sendMessages({
      trigger: 'submit-message',
      chatId: 'chat',
      messageId: undefined,
      messages,
      abortSignal: new AbortController().signal,
    });
    const chunks: UIMessageChunk[] = [];
    const reader = stream.getReader();

    for (let next = await reader.read(); !next.done; next = await reader.read())
      chunks.push(next.value);

    return {
      bodies,
      text: chunks
        .map(chunk => (chunk.type === 'text-delta' ? chunk.delta : ''))
        .join(''),
      errors: chunks.flatMap(chunk =>
        chunk.type === 'error' ? [chunk.errorText] : [],
      ),
    };
  }

  it('tries a step that Ollama breaks off once more', async () => {
    const { bodies, text, errors } = await reply([
      [says({ thinking: 'Hmm' }), says({ content: 'Now the table. ' }), BROKEN],
      [says({ thinking: 'So' }), says({ content: 'It is there.' }), done],
    ]);

    expect(errors).toEqual([]);
    expect(text).toBe('Now the table. It is there.');
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).not.toContain('broke off');
    expect(bodies[1]).toContain('broke off and was not kept');
    expect(bodies[1]).toContain('XML syntax error on line 15');
  });

  it('says what went wrong when that fails too', async () => {
    const { bodies, errors } = await reply([
      [says({ content: 'Now the table:' }), BROKEN],
      [BROKEN],
    ]);

    expect(bodies).toHaveLength(2);
    expect(errors).toEqual([
      'Ollama could not read what the model wrote, or stopped halfway (XML syntax error on line 15: unexpected EOF).',
    ]);
  });

  it('does not repeat by itself what took long', async () => {
    const now = vi.spyOn(Date, 'now');
    let minutes = 0;
    now.mockImplementation(() => (minutes += 4) * 60_000);
    const { bodies, errors } = await reply([
      [says({ thinking: 'Round and round' }), BROKEN],
    ]).finally(() => now.mockRestore());

    expect(bodies).toHaveLength(1);
    expect(errors).toEqual([expect.stringContaining('stopped halfway')]);
  });

  it('goes on when it stopped after only thinking, once', async () => {
    const execute = vi.fn(async () => 'made');
    const tools = { make: tool({ inputSchema: z.object({}), execute }) };
    const ONLY_THOUGHT = [
      says({ thinking: 'function view() {' }),
      says({ content: '\n' }),
      done,
    ];
    const now = vi.spyOn(Date, 'now');
    let minutes = 0;
    now.mockImplementation(() => (minutes += 4) * 60_000);
    const { bodies, text, errors } = await reply(
      [ONLY_THOUGHT, [calls('make', {}), done], ONLY_THOUGHT, ONLY_THOUGHT],
      tools,
    ).finally(() => now.mockRestore());

    expect(execute).toHaveBeenCalledOnce();
    // The second time it has nothing to say either.
    expect(errors).toEqual([
      expect.stringContaining('stopped after only thinking, twice'),
    ]);
    expect(text.trim()).toBe('');
    expect(bodies).toHaveLength(4);
    expect(bodies.map(body => body.includes('no tool call arrived'))).toEqual([
      false,
      true,
      false,
      true,
    ]);
  });

  it('leaves thoughts that got too long as they are', async () => {
    const cutOff = { ...done, done_reason: 'length' };
    const TOO_LONG = [says({ thinking: 'Round and round' }), cutOff];
    const first = await reply([TOO_LONG]);

    expect(first.bodies).toHaveLength(1);
    expect(first.errors).toEqual([]);

    // The same for the step that was asked for once more.
    const second = await reply([[says({ thinking: 'Hmm' }), done], TOO_LONG]);

    expect(second.bodies).toHaveLength(2);
    expect(second.errors).toEqual([]);
  });

  it('never repeats a step that called a tool, but goes on from there', async () => {
    const execute = vi.fn(async () => 'made');
    const { bodies, text, errors } = await reply(
      [
        [calls('make', {}), BROKEN],
        [says({ content: 'Made.' }), done],
      ],
      { make: tool({ inputSchema: z.object({}), execute }) },
    );

    expect(execute).toHaveBeenCalledOnce();
    expect(bodies[1]).toContain('made');
    expect(text).toBe('Made.');
    expect(errors).toEqual([]);
  });

  it('says so when the model cannot even read the instructions', async () => {
    const tools = {
      look: tool({
        description: 'Rules. '.repeat(16_000),
        inputSchema: z.object({}),
      }),
    };

    for (const context of [8192, 16_384])
      await expect(
        reply([[done]], tools, { show: { parameters: `num_ctx ${context}` } }),
      ).rejects.toThrow(
        `This model reads at most ${context} tokens at once, and the instructions`,
      );

    const { errors } = await reply([[says({ content: 'Hi' }), done]], tools);
    expect(errors).toEqual([]);
  });

  it('leaves room for the longest answer of a model', async () => {
    const { bodies } = await reply(
      Array.from({ length: 30 }, () => [calls('look', {}), done]),
      {
        look: tool({
          inputSchema: z.object({}),
          execute: async () => 'x'.repeat(9000),
        }),
      },
    );
    const { num_ctx, num_predict } = JSON.parse(bodies[0]).options;

    // Ollama counts a token per 3.3 characters here.
    expect(Math.max(...bodies.map(body => body.length / 3.3))).toBeLessThan(
      num_ctx - num_predict,
    );
  });

  it('leaves out old tool output when the context fills up', async () => {
    const steps = 12;
    const { bodies } = await reply(
      Array.from({ length: steps }, () => [calls('look', {}), done]),
      {
        look: tool({
          inputSchema: z.object({}),
          execute: async () => 'x'.repeat(9000),
        }),
      },
      { show: { parameters: 'num_ctx 16000' } },
    );

    expect(bodies).toHaveLength(steps + 1);
    expect(Math.max(...bodies.map(body => body.length))).toBeLessThan(48_000);
    expect(bodies.at(-1)).toContain('call look again');
  });

  const thought = (text: string, answer: string) => ({
    id: answer,
    role: 'assistant' as const,
    parts: [
      { type: 'reasoning' as const, text },
      { type: 'text' as const, text: answer },
    ],
  });
  const asks = (text: string) => ({
    id: text,
    role: 'user' as const,
    parts: [{ type: 'text' as const, text }],
  });

  it('thinks, and gets back what it thought in this reply only', async () => {
    const { bodies } = await reply(
      [
        [says({ thinking: 'First look' }), calls('look', {}), done],
        [says({ content: 'There.' }), done],
      ],
      { look: tool({ inputSchema: z.object({}), execute: async () => 'x' }) },
      { show: { capabilities: ['thinking'] } },
      [asks('Hi'), thought('An older thought', 'Hello'), asks('Look')],
    );
    const [first, second] = bodies.map(body => JSON.parse(body));

    expect(first.think).toBe(true);
    expect(bodies.join()).not.toContain('An older thought');
    expect(first.messages.at(-2)).toMatchObject({ content: 'Hello' });
    expect(second.messages.at(-2)).toMatchObject({
      role: 'assistant',
      thinking: 'First look',
    });
  });

  it('counts what it thinks as part of the context, and leaves out the oldest', async () => {
    const steps = 12;
    const { bodies } = await reply(
      Array.from({ length: steps }, (_, i) => [
        says({ thinking: `Thought ${i}. ${'Hmm. '.repeat(1800)}` }),
        calls('look', {}),
        done,
      ]),
      { look: tool({ inputSchema: z.object({}), execute: async () => 'x' }) },
      { show: { parameters: 'num_ctx 16000' } },
    );

    expect(Math.max(...bodies.map(body => body.length))).toBeLessThan(48_000);
    expect(bodies.at(-1)).not.toContain('Thought 0.');
    expect(bodies.at(-1)).toContain('Thought 11.');
  });
});
