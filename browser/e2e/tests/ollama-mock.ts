import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, type Page } from '@playwright/test';
import type { DiagnosticCollector } from './diagnostic-collector';

export type Call = { name: string; arguments: Record<string, unknown> };
type Message = { role: string; content: string };

export type Reply = {
  calls?: Call[];
  text?: string;
  /** What it thinks before that. */
  thinking?: string;
  /** Sends the text and the thinking in parts, as a real model does. */
  parts?: { chars: number; everyMs: number };
  /** Why it ended, when not because it was done. */
  doneReason?: string;
  /** Breaks the answer off with this error. */
  error?: string;
  /** How long the model says the prompt was. */
  promptTokens?: number;
};

/**
 * A local model that follows a script: one answer per request, each held back
 * until the test calls `next()`, so what the person sees meanwhile can be
 * checked. `answers` get what the tools answered so far.
 */
export async function fakeOllama(answers: ((results: string[]) => Reply)[]) {
  const requests: {
    options?: { num_ctx?: number; num_predict?: number };
    think?: boolean;
    messages: Message[];
  }[] = [];
  const waiting: (() => void)[] = [];
  const server: Server = createServer(async (request, response) => {
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Access-Control-Allow-Headers', '*');

    if (request.method === 'OPTIONS') return response.end();

    let raw = '';
    for await (const chunk of request) raw += chunk;

    if (request.url === '/api/tags')
      return response.end(
        JSON.stringify({ models: [{ name: 'qwen:test', model: 'qwen:test' }] }),
      );

    if (request.url === '/api/show')
      return response.end(
        JSON.stringify({
          model_info: { 'qwen3.context_length': 262_144 },
          capabilities: ['completion', 'tools', 'thinking'],
        }),
      );

    const body = JSON.parse(raw);
    const step = requests.length;
    requests.push(body);
    await new Promise<void>(resolve => waiting.push(resolve));

    const results = (body.messages as Message[])
      .filter(m => m.role === 'tool')
      .map(m => m.content);
    const {
      calls = [],
      text = '',
      thinking = '',
      parts,
      doneReason,
      error,
      promptTokens,
    } = answers[step]?.(results) ?? {};
    const line = (value: object) =>
      response.write(
        `${JSON.stringify({
          model: 'qwen:test',
          created_at: new Date().toISOString(),
          ...value,
        })}\n`,
      );

    for (const [key, all] of Object.entries({ thinking, content: text })) {
      if (!parts || !all) continue;

      for (let at = 0; at < all.length; at += parts.chars) {
        if (response.destroyed) return;
        const part = all.slice(at, at + parts.chars);
        line({
          message: { role: 'assistant', content: '', [key]: part },
          done: false,
        });
        await new Promise(resolve => setTimeout(resolve, parts.everyMs));
      }
    }

    line({
      message: {
        role: 'assistant',
        ...(parts ? { content: '' } : { content: text, thinking }),
        tool_calls: calls.map(call => ({ function: call })),
      },
      done: false,
    });

    if (error) return response.end(`${JSON.stringify({ error })}\n`);

    line({
      message: { role: 'assistant', content: '' },
      done: true,
      done_reason: doneReason ?? 'stop',
      prompt_eval_count: promptTokens ?? 10,
      eval_count: 5,
    });
    response.end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));

  return {
    url: `http://localhost:${(server.address() as AddressInfo).port}`,
    requests,
    waiting: () => waiting.length,
    /** Lets the model give its next answer. */
    next: async () => {
      // Before it asks again the app does what the last answer said. Making an
      // app with its tables takes seconds on a drive a server hosts.
      await expect
        .poll(() => waiting.length, { timeout: 30_000 })
        .toBeGreaterThan(0);
      waiting.shift()!();
    },
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

/** Makes the chat use the model at `url`, from the next page that opens. */
export async function useModel(page: Page, url: string, id = 'qwen:test') {
  await page.addInitScript(
    ([ollama, model]) => {
      // Not in the app's own frame, which has no storage.
      if (window !== window.top) return;

      const set = (key: string, value: unknown) =>
        localStorage.setItem(key, JSON.stringify(value));
      set('atomic.ai.enabled', true);
      set('atomic.ai.setupComplete', true);
      set('atomic.ai.ollama-url', ollama);
      set('atomic.ai.defaultChatModel', { id: model, provider: 'ollama' });
      set('atomic.ai.shouldGenerateTitles', false);
    },
    [url, id],
  );
}

/** What the frame of `run_code` logs, once per frame. */
export function expectCodeFrame(diagnostics: {
  expect: DiagnosticCollector['expect'];
}) {
  diagnostics.expect(
    'error',
    /^Unrecognized Content-Security-Policy directive 'webrtc'/,
    'The policy of code-frame.html has a directive this browser does not know.',
    1,
  );
}
