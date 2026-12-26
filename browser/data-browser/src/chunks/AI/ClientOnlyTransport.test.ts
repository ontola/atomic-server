// @wc-ignore-file
import { tool, type ToolSet, type UIMessageChunk } from 'ai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AIProvider } from '@components/AI/aiContstants';
import { ClientOnlyTransport } from './ClientOnlyTransport';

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
      addContextToMessages: async (messages: unknown) => messages,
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
  async function reply(answers: Line[][], tools: ToolSet = {}, more = {}) {
    const bodies: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (String(url).endsWith('/api/show')) return Response.json({});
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
        ollamaURL: 'http://localhost:11434',
        model: { id: 'qwen:test', provider: AIProvider.Ollama },
        selectedAgent: { systemPrompt: '' },
        tools,
        addContextToMessages: async (messages: unknown) => messages,
        ...more,
      } as unknown as ConstructorParameters<typeof ClientOnlyTransport>[0],
      () => 'id',
      async prompt => prompt,
    );
    const stream = await transport.sendMessages({
      trigger: 'submit-message',
      chatId: 'chat',
      messageId: undefined,
      messages: [
        { id: '1', role: 'user', parts: [{ type: 'text', text: 'Hi' }] },
      ],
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
    expect(bodies[1]).toBe(bodies[0]);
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
      { contextLength: 16_000 },
    );

    expect(bodies).toHaveLength(steps + 1);
    expect(Math.max(...bodies.map(body => body.length))).toBeLessThan(48_000);
    expect(bodies.at(-1)).toContain('call look again');
  });
});
