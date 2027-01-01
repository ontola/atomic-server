// @wc-ignore-file
import { generateText } from 'ai';
import { afterEach, expect, it, vi } from 'vitest';
import {
  answerLengthFromShow,
  contextLengthFromShow,
  MAX_OLLAMA_ANSWER,
  MAX_OLLAMA_CONTEXT,
  ollamaModel,
} from './useOllamaModelContext';

afterEach(() => vi.unstubAllGlobals());

it('takes the Modelfile’s own context, else the model’s up to our maximum', () => {
  const model_info = { 'qwen3.context_length': 262_144 };

  expect(
    contextLengthFromShow({
      parameters: 'temperature 0.6\nnum_ctx                        131072',
      model_info,
    }),
  ).toBe(131_072);
  expect(contextLengthFromShow({ model_info })).toBe(MAX_OLLAMA_CONTEXT);
  expect(
    contextLengthFromShow({ model_info: { 'phi.context_length': 16_384 } }),
  ).toBe(16_384);
  expect(contextLengthFromShow({})).toBe(MAX_OLLAMA_CONTEXT);
});

it('takes the Modelfile’s own limit of an answer, else ours', () => {
  expect(
    answerLengthFromShow({ parameters: 'num_ctx 8192\nnum_predict    4096' }),
  ).toBe(4096);
  expect(answerLengthFromShow({ parameters: 'num_predict -1' })).toBe(
    MAX_OLLAMA_ANSWER,
  );
  expect(answerLengthFromShow({})).toBe(MAX_OLLAMA_ANSWER);
  // Never most of a small context.
  expect(answerLengthFromShow({ parameters: 'num_ctx 16384' })).toBe(6144);
});

it('sends that context with every call, and asks for it once', async () => {
  const asked: { url: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      asked.push({ url: String(url), body: JSON.parse(String(init.body)) });

      return Response.json(
        String(url).endsWith('/api/show')
          ? { model_info: { 'qwen3.context_length': 32_768 } }
          : {
              model: 'qwen3',
              created_at: '2026-12-25T00:00:00Z',
              message: { role: 'assistant', content: 'Hi' },
              done: true,
              prompt_eval_count: 1,
              eval_count: 1,
            },
      );
    }),
  );
  const model = ollamaModel('http://ollama.test', 'qwen3');

  await generateText({ model, prompt: 'Hello', temperature: 0.2 });
  await generateText({ model, prompt: 'Again' });

  expect(asked.map(({ url }) => url)).toEqual([
    'http://ollama.test/api/show',
    'http://ollama.test/api/chat',
    'http://ollama.test/api/chat',
  ]);
  expect(asked[1].body).toMatchObject({
    model: 'qwen3',
    options: { num_ctx: 32_768, num_predict: 12_288 },
  });
  expect(asked[2].body.options).toEqual({
    num_ctx: 32_768,
    num_predict: 12_288,
  });
});

it.each([
  // What we ask for, what the model can, what is sent.
  [true, ['completion', 'tools', 'thinking'], true],
  [true, ['completion', 'tools'], false],
  [true, undefined, false],
  [undefined, ['completion', 'thinking'], false],
])(
  'lets a model think only when asked, and when it can (%s, %s)',
  async (think, capabilities, sent) => {
    let body: Record<string, unknown> = {};
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (String(url).endsWith('/api/show'))
        return Response.json({ capabilities });
      body = JSON.parse(String(init.body));

      return Response.json({
        model: 'qwen3',
        created_at: '2026-12-25T00:00:00Z',
        message: { role: 'assistant', content: 'Hi' },
        done: true,
      });
    });
    const url = `http://think-${think}-${capabilities?.length}.test`;
    await generateText({
      model: ollamaModel(url, 'qwen3', { think }),
      prompt: 'Hello',
    });

    expect(body.think).toBe(sent);
  },
);
