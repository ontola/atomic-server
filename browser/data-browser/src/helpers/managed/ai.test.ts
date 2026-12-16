// @vitest-environment jsdom
// @wc-ignore-file
import { afterEach, expect, it, vi } from 'vitest';
import { streamText, generateText } from 'ai';
import { createHostedModel } from '../../chunks/AI/hostedModel';
import { enableHostedAI, getHostedAIStatus, HOSTED_AI_USAGE_EVENT } from './ai';
import { managedFetch } from './api';
import { getManagedAccount } from './session';

vi.mock('./api', () => ({
  hasManagedApi: () => true,
  getManagedDeviceToken: () => null,
  managedFetch: vi.fn(),
}));
vi.mock('./session', () => ({ getManagedAccount: vi.fn() }));
afterEach(() => vi.resetAllMocks());

it('does not ask for a balance without an authenticated account', async () => {
  vi.mocked(getManagedAccount).mockResolvedValue(null);
  expect(await getHostedAIStatus()).toBeUndefined();
  expect(managedFetch).not.toHaveBeenCalled();
});

it('sends explicit consent and reports a rejected request', async () => {
  vi.mocked(managedFetch).mockResolvedValue(
    new Response('{}', { status: 403 }),
  );
  await expect(enableHostedAI()).rejects.toThrow('Could not enable');
  expect(managedFetch).toHaveBeenCalledWith(
    '/ai/consent',
    expect.objectContaining({ body: '{"accepted":true}' }),
  );
});

it('uses the authenticated control plane without sending the placeholder provider key', async () => {
  vi.mocked(managedFetch).mockResolvedValue(
    new Response(JSON.stringify({ error: 'Account credits exhausted' }), {
      status: 402,
    }),
  );
  const result = streamText({
    model: createHostedModel('google/gemini-2.5-flash'),
    prompt: 'Hello',
    maxRetries: 0,
    onError: () => {},
  });
  await expect(result.text).rejects.toThrow();
  expect(managedFetch).toHaveBeenCalledTimes(1);
  const [path, init] = vi.mocked(managedFetch).mock.calls[0];
  expect(path).toBe('/ai/chat/completions');
  expect(new Headers(init?.headers).has('Authorization')).toBe(false);
  // Firefox/Zen preserves the SDK's custom User-Agent, unlike Chromium.
  // Only the control-plane JSON header belongs on this cross-origin request.
  expect([...new Headers(init?.headers).keys()]).toEqual(['content-type']);
});

it('omits empty replies on continuation without dropping tool calls, results or signatures', async () => {
  const signature = {
    type: 'reasoning.encrypted',
    format: 'google-gemini-v1',
    id: 'call_1',
    data: 'test-signature',
  };
  vi.mocked(managedFetch).mockResolvedValue(
    new Response('data: [DONE]\n\n', {
      headers: { 'Content-Type': 'text/event-stream' },
    }),
  );
  const result = await createHostedModel(
    '~google/gemini-flash-latest',
  ).doStream({
    prompt: [
      { role: 'user', content: [{ type: 'text', text: 'Start' }] },
      { role: 'assistant', content: [{ type: 'reasoning', text: 'Partial' }] },
      { role: 'assistant', content: [{ type: 'text', text: '  ' }] },
      { role: 'user', content: [{ type: 'text', text: 'Check the title' }] },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolName: 'read',
            toolCallId: 'call_1',
            input: {},
            providerOptions: { openrouter: { reasoning_details: [signature] } },
          },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolName: 'read',
            toolCallId: 'call_1',
            output: { type: 'text', value: 'Notes' },
          },
        ],
      },
      { role: 'assistant', content: [{ type: 'text', text: 'Notes' }] },
      { role: 'user', content: [{ type: 'text', text: 'Continue' }] },
    ],
  });
  await result.stream.cancel();
  expect(managedFetch).toHaveBeenCalledOnce();
  const request = JSON.parse(
    String(vi.mocked(managedFetch).mock.calls[0][1]?.body),
  );
  expect(request.messages).toMatchObject([
    { role: 'user', content: 'Start' },
    { role: 'user', content: 'Check the title' },
    {
      role: 'assistant',
      tool_calls: [{ id: 'call_1' }],
      reasoning_details: [signature],
    },
    { role: 'tool', tool_call_id: 'call_1', content: 'Notes' },
    { role: 'assistant', content: 'Notes' },
    { role: 'user', content: 'Continue' },
  ]);
});

it('supports non-streaming title generation using the same account endpoint', async () => {
  vi.mocked(managedFetch).mockResolvedValue(
    new Response(
      JSON.stringify({
        id: 'gen-title',
        object: 'chat.completion',
        created: 1,
        model: 'google/gemini-2.5-flash',
        choices: [
          {
            index: 0,
            finish_reason: 'stop',
            message: { role: 'assistant', content: 'My notes' },
          },
        ],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 2,
          total_tokens: 12,
          cost: 0.00001,
        },
      }),
      { headers: { 'Content-Type': 'application/json' } },
    ),
  );
  const result = await generateText({
    model: createHostedModel('google/gemini-2.5-flash'),
    prompt: 'Title',
    maxRetries: 0,
  });
  expect(result.text).toBe('My notes');
  expect(managedFetch).toHaveBeenCalledWith(
    '/ai/chat/completions',
    expect.any(Object),
  );
});

it('refreshes the balance when the SDK cancels a completed response stream', async () => {
  const refresh = vi.fn();
  window.addEventListener(HOSTED_AI_USAGE_EVENT, refresh);

  try {
    vi.mocked(managedFetch).mockResolvedValue(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                'data: {"id":"gen","object":"chat.completion.chunk","created":1,"model":"test","choices":[{"index":0,"delta":{"content":"Hello"},"finish_reason":null}]}\n\n',
              ),
            );
          },
        }),
        { headers: { 'Content-Type': 'text/event-stream' } },
      ),
    );
    const result = await createHostedModel('test').doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
    });
    const reader = result.stream.getReader();
    await reader.read();
    await reader.cancel();
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  } finally {
    window.removeEventListener(HOSTED_AI_USAGE_EVENT, refresh);
  }
});
