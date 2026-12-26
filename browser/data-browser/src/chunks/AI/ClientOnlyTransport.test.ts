// @wc-ignore-file
import { afterEach, expect, it, vi } from 'vitest';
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
