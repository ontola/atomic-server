// @wc-ignore-file
import { afterEach, expect, it, vi } from 'vitest';
import { AIProvider } from '@components/AI/aiContstants';
import { ClientOnlyTransport } from './ClientOnlyTransport';
import { currentTimeNote, withCurrentTime } from './currentTime';
import atomicAgentPrompt from './system-prompts/atomic-agent.md?raw';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('gives the time in the time zone of the person', () => {
  vi.stubEnv('TZ', 'Asia/Kolkata');
  expect(currentTimeNote(new Date('2026-12-26T19:59:51Z'))).toContain(
    'Sunday 2026-12-27 01:29, UTC+05:30 (Asia/',
  );
  vi.stubEnv('TZ', 'America/New_York');
  expect(currentTimeNote(new Date('2026-12-26T01:59:51Z'))).toContain(
    'Friday 2026-12-25 20:59, UTC-05:00',
  );
});

it('changes only the latest user message', () => {
  const messages = [
    { role: 'user' as const, content: 'One' },
    { role: 'assistant' as const, content: 'Two' },
    { role: 'user' as const, content: 'Three' },
    { role: 'assistant' as const, content: 'Four' },
  ];
  const now = new Date();
  const sent = withCurrentTime(messages, now);

  expect([sent[0], sent[1], sent[3]]).toEqual([
    messages[0],
    messages[1],
    messages[3],
  ]);
  expect(sent[2].content).toEqual([
    { type: 'text', text: 'Three' },
    { type: 'text', text: currentTimeNote(now) },
  ]);
  expect(messages[2].content).toBe('Three');
});

it('starts requests the same, but leaves {{timestamp}} to who uses it', async () => {
  // The drive may only come after the instructions all drives share.
  expect(atomicAgentPrompt).not.toContain('{{timestamp}}');
  expect(atomicAgentPrompt.indexOf('{{')).toBeGreaterThan(10_000);

  const bodies: string[] = [];
  vi.stubGlobal('fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    if (String(url).endsWith('/chat')) bodies.push(String(init?.body));

    return Response.json({
      model: 'm',
      created_at: '2026-01-01T00:00:00Z',
      message: { role: 'assistant', content: 'Done' },
      done: true,
      done_reason: 'stop',
    });
  });

  for (const systemPrompt of ['Be kind.', 'It is {{timestamp}}.']) {
    const transport = new ClientOnlyTransport(
      {
        ollamaURL: 'http://localhost:11434',
        model: { id: 'm', provider: AIProvider.Ollama },
        selectedAgent: { systemPrompt },
        tools: {},
        addContextToMessages: async (messages: unknown) => messages,
      } as unknown as ConstructorParameters<typeof ClientOnlyTransport>[0],
      () => 'id',
      async prompt => prompt.replaceAll('{{timestamp}}', 'NOW'),
    );
    await transport.runLiveTask(
      [{ id: '1', role: 'user', parts: [{ type: 'text', text: 'Hi' }] }],
      new AbortController().signal,
    );
  }

  expect(bodies[0]).toContain('Be kind.');
  expect(bodies[0]).toContain('it is now');
  expect(bodies[1]).toContain('It is NOW.');
  expect(bodies[1]).not.toContain('it is now');
});
