// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { AIProvider } from '@components/AI/aiContstants';
import { managedFetch } from '@helpers/managed/api';
import { generateMinutes } from './generateMinutes';

vi.mock('@helpers/managed/api', () => ({ managedFetch: vi.fn() }));
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

const settings = {
  enableAI: true,
  enableIncludedAI: vi.fn(async () => {}),
  genFeaturesModel: { id: 'included/model', provider: AIProvider.Hosted },
  isProviderAvailable: (provider: AIProvider) => provider === AIProvider.Hosted,
  openRouterApiKey: undefined,
  openRouterZdr: true,
  ollamaEndpoint: undefined,
};
const input = {
  settings,
  transcript: '00:13 Microphone: We gaan morgen naar Utrecht.',
  notes: 'Sam koopt kaartjes.',
  signal: new AbortController().signal,
};

function completion(content: string, finish = 'stop') {
  return Response.json({
    id: 'meeting',
    object: 'chat.completion',
    created: 1,
    model: 'included/model',
    choices: [
      {
        index: 0,
        finish_reason: finish,
        message: { role: 'assistant', content },
      },
    ],
  });
}

it('uses the hosted model, keeping notes and speech out of system instructions and disabling tools', async () => {
  vi.mocked(managedFetch).mockResolvedValueOnce(
    completion('<think>test</think>\n## Acties\n- Sam koopt kaartjes.'),
  );
  await expect(generateMinutes(input)).resolves.toBe(
    '## Acties\n- Sam koopt kaartjes.',
  );
  const [path, init] = vi.mocked(managedFetch).mock.calls[0];
  const body = JSON.parse(String(init?.body));
  expect(settings.enableIncludedAI).toHaveBeenCalledBefore(
    vi.mocked(managedFetch),
  );
  expect(path).toBe('/ai/chat/completions');
  expect(body.model).toBe('included/model');
  expect(body.tools).toBeUndefined();
  expect(body.messages[0].role).toBe('system');
  expect(body.messages[0].content).not.toContain(input.transcript);
  expect(body.messages[1].role).toBe('user');
  expect(body.messages[1].content).toContain(input.transcript);
  expect(body.messages[1].content).toContain(input.notes);
});

it('uses the configured personal model and privacy setting when available', async () => {
  const request = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(completion('## Besluiten'));
  await generateMinutes({
    ...input,
    settings: {
      ...settings,
      genFeaturesModel: { id: 'my/model', provider: AIProvider.OpenRouter },
      isProviderAvailable: () => true,
      openRouterApiKey: 'test-key',
    },
  });
  const [url, init] = request.mock.calls[0];
  expect(String(url)).toBe('https://openrouter.ai/api/v1/chat/completions');
  expect(JSON.parse(String(init?.body))).toMatchObject({
    model: 'my/model',
    provider: { zdr: true },
  });
  expect(managedFetch).not.toHaveBeenCalled();
  expect(settings.enableIncludedAI).not.toHaveBeenCalled();
});

it('does not send the transcript when hosted consent fails', async () => {
  settings.enableIncludedAI.mockRejectedValueOnce(new Error('Consent failed'));
  await expect(generateMinutes(input)).rejects.toThrow('Consent failed');
  expect(managedFetch).not.toHaveBeenCalled();
});

it('updates the earlier draft with the end of a long transcript and the notes', async () => {
  vi.mocked(managedFetch)
    .mockResolvedValueOnce(completion('Eerste besluit'))
    .mockResolvedValueOnce(completion('Nieuw besluit'));
  const transcript =
    'Eerste spreker\n' + 'Gesprek\n'.repeat(5_000) + 'Laatste spreker';
  await expect(
    generateMinutes({
      ...input,
      transcript,
      settings: { ...settings, hostedAI: { consent: true } },
    }),
  ).resolves.toBe('Nieuw besluit');
  const prompts = vi
    .mocked(managedFetch)
    .mock.calls.map(
      ([, init]) =>
        JSON.parse(String(init?.body)).messages[1].content as string,
    );
  expect(prompts).toHaveLength(2);
  expect(settings.enableIncludedAI).not.toHaveBeenCalled();
  expect(prompts[0]).toContain('Eerste spreker');
  expect(prompts[0]).not.toContain('Laatste spreker');
  expect(prompts[1]).toContain('Eerste besluit');
  expect(prompts[1]).toContain('Laatste spreker');
  expect(prompts[1]).toContain(input.notes);
});

it('stops after cancellation even when the provider completes the current request', async () => {
  const controller = new AbortController();
  vi.mocked(managedFetch).mockImplementationOnce(async () => {
    controller.abort();

    return completion('Partial');
  });
  await expect(
    generateMinutes({
      ...input,
      transcript: 'a'.repeat(40_000),
      signal: controller.signal,
    }),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(managedFetch).toHaveBeenCalledTimes(1);
});

it('makes no request for an empty transcript, disabled AI or excessive input', async () => {
  await expect(
    generateMinutes({ ...input, transcript: '  ' }),
  ).rejects.toMatchObject({
    code: 'empty',
  });
  await expect(
    generateMinutes({
      ...input,
      settings: { ...settings, enableAI: false },
    }),
  ).rejects.toMatchObject({ code: 'noModel' });
  await expect(
    generateMinutes({ ...input, transcript: 'a'.repeat(600_000) }),
  ).rejects.toMatchObject({ code: 'tooLong' });
  expect(managedFetch).not.toHaveBeenCalled();
  expect(settings.enableIncludedAI).not.toHaveBeenCalled();
});

it('rejects empty or incomplete responses instead of returning partial minutes', async () => {
  vi.mocked(managedFetch)
    .mockResolvedValueOnce(completion('<think>Only reasoning'))
    .mockResolvedValueOnce(completion('Incomplete', 'length'));
  await expect(generateMinutes(input)).rejects.toMatchObject({
    code: 'unusable',
  });
  await expect(generateMinutes(input)).rejects.toMatchObject({
    code: 'unusable',
  });
});
