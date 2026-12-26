import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** One request to the model and what came back. */
export interface Turn {
  turn: number;
  contextLength?: number;
  /** Whether it was asked to think. */
  think: boolean;
  /** Whether tools were offered: without them it is a summary, not an answer. */
  withTools: boolean;
  text: string;
  calls: string[];
  promptTokens: number;
  tokens: number;
  /** Why there is no good answer, if so. */
  problem?: string;
}

export interface ToolResult {
  tool: string;
  content: string;
}

interface Message {
  role: string;
  content: string;
  tool_calls?: { function: { name: string } }[];
}

interface Line {
  message?: {
    content?: string;
    thinking?: string;
    tool_calls?: { function: { name: string; arguments: unknown } }[];
  };
  error?: string;
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
  eval_duration?: number;
  prompt_eval_duration?: number;
  load_duration?: number;
}

const seconds = (ns?: number) => ns && Math.round(ns / 1e8) / 10;

/** Sits between the app and Ollama, and keeps every request and answer. */
export async function ollamaProxy(
  ollama: string,
  {
    folder,
    think,
    log,
  }: {
    folder: string;
    /** Left out, it is what the app asks for. */
    think?: boolean;
    log: Log;
  },
) {
  const turns: Turn[] = [];
  const results: ToolResult[] = [];
  const heard = new Set<string>();
  const running = new Set<AbortController>();
  let asked = 0;
  let stopped = false;

  /** What the tools answered to the last calls of the model. */
  function hearResults(messages: Message[]) {
    const last = messages.findLastIndex(each => each.role === 'assistant');
    const calls = messages[last]?.tool_calls ?? [];
    const answers = messages
      .slice(last + 1)
      .filter(each => each.role === 'tool');

    for (const [i, { content }] of answers.entries()) {
      // A request that is repeated has the same answers in the same place.
      const key = `${last} ${i} ${content}`;
      if (heard.has(key)) continue;
      heard.add(key);
      results.push({ tool: calls[i]?.function.name ?? '?', content });
    }
  }

  const server = createServer(async (request, response) => {
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Access-Control-Allow-Headers', '*');
    if (request.method === 'OPTIONS') return void response.end();

    let body = '';
    for await (const chunk of request) body += chunk;
    const chat = request.url === '/api/chat';

    if (stopped && chat) {
      response.statusCode = 503;

      return void response.end('{"error":"This case is over."}');
    }

    const abort = new AbortController();
    response.on('close', () => abort.abort());
    let turn: Turn | undefined;

    if (chat) {
      const sent = JSON.parse(body);

      if (think !== undefined) {
        sent.think = think;
        body = JSON.stringify(sent);
      }

      running.add(abort);
      turn = {
        turn: ++asked,
        contextLength: sent.options?.num_ctx,
        think: sent.think === true,
        withTools: (sent.tools?.length ?? 0) > 0,
        text: '',
        calls: [],
        promptTokens: 0,
        tokens: 0,
      };
      hearResults(sent.messages);
      writeFileSync(join(folder, `turn-${asked}-request.json`), body);
      log({
        turn: asked,
        sent: {
          num_ctx: turn.contextLength,
          think: sent.think,
          messages: sent.messages.length,
          tools: sent.tools?.length ?? 0,
          chars: body.length,
          last: String(sent.messages.at(-1)?.content).slice(0, 1500),
        },
      });
    }

    let text = '';

    try {
      const answer = await fetch(`${ollama}${request.url}`, {
        method: request.method,
        headers: { 'Content-Type': 'application/json' },
        body: body || undefined,
        signal: abort.signal,
      });
      response.statusCode = answer.status;
      const decoder = new TextDecoder();

      for await (const chunk of answer.body ?? []) {
        text += decoder.decode(chunk, { stream: true });
        response.write(chunk);
      }

      if (turn && !answer.ok) turn.problem = `status ${answer.status}`;
    } catch (error) {
      if (turn) turn.problem = String(error);
    } finally {
      if (turn) {
        const lines = text.split('\n').flatMap(readLine);
        const end = lines.at(-1);
        turn.text = lines.map(each => each.message?.content ?? '').join('');
        turn.calls = lines.flatMap(each =>
          (each.message?.tool_calls ?? []).map(call => call.function.name),
        );
        turn.promptTokens = end?.prompt_eval_count ?? 0;
        turn.tokens = end?.eval_count ?? 0;
        turn.problem ??=
          lines.find(each => each.error)?.error ??
          (end?.done_reason === 'length' ? 'out of tokens' : undefined);
        turns.push(turn);
        writeFileSync(join(folder, `turn-${turn.turn}-answer.jsonl`), text);
        log({
          ...turn,
          calls: lines.flatMap(each => each.message?.tool_calls ?? []),
          thinkingChars: lines
            .map(each => each.message?.thinking ?? '')
            .join('').length,
          promptSeconds: seconds(end?.prompt_eval_duration),
          seconds: seconds(end?.eval_duration),
          loadSeconds: seconds(end?.load_duration),
        });
      }

      running.delete(abort);
      response.end();
    }
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));

  return {
    url: `http://localhost:${(server.address() as AddressInfo).port}`,
    turns,
    results,
    busy: () => running.size > 0,
    /** The model is not asked anything after this. */
    stop: () => {
      stopped = true;
      for (const abort of running) abort.abort();
    },
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

export type Log = (value: object) => void;

/** The last line may have been broken off. */
function readLine(line: string): Line[] {
  try {
    return line ? [JSON.parse(line)] : [];
  } catch {
    return [];
  }
}
