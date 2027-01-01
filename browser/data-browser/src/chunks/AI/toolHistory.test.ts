import { describe, expect, it } from 'vitest';
import { ai } from '@tomic/react';
import type { ToolUIPart } from 'ai';
import {
  modelMessagesWithToolRecovery,
  restoreToolPart,
  toolPartValues,
} from './toolHistory';
import type { AtomicUIMessage } from './types';

const roundTrip = (part: ToolUIPart) => {
  const values = toolPartValues(part);

  return restoreToolPart({
    toolName: values[ai.properties.toolName],
    toolId: values[ai.properties.toolId],
    toolInput: values[ai.properties.toolInput],
    toolOutput: values[ai.properties.toolOutput],
    toolResultIsError: values[ai.properties.toolResultIsError],
  });
};

describe('tool history recovery', () => {
  it.each(['input-streaming', 'input-available'] as const)(
    'continues after %s without inventing a result or replaying a call',
    async state => {
      const messages: AtomicUIMessage[] = [
        {
          id: 'a',
          role: 'assistant',
          parts: [
            { type: 'tool-save', toolCallId: 'call_3517162', state, input: {} },
            {
              type: 'tool-read',
              toolCallId: 'done',
              state: 'output-available',
              input: {},
              output: { price: 3 },
            },
          ],
        },
        { id: 'u', role: 'user', parts: [{ type: 'text', text: 'Continue' }] },
      ];
      const before = structuredClone(messages);
      const result = await modelMessagesWithToolRecovery(messages);
      const serialized = JSON.stringify(result);
      expect(serialized).toContain('outcome is unknown');
      expect(serialized).not.toContain('"toolCallId":"call_3517162"');
      expect(serialized).toContain('"toolCallId":"done"');
      expect(serialized).toContain('"type":"tool-result"');
      expect(serialized).toContain('Continue');
      expect(messages).toEqual(before);
    },
  );
  it.each([false, 0, '', null])(
    'preserves completed output %s through storage',
    output => {
      const part: ToolUIPart = {
        type: 'tool-example',
        toolCallId: 'done',
        state: 'output-available',
        input: {},
        output,
      };
      expect(roundTrip(part)).toEqual(part);
    },
  );
  it('preserves tool failures as model-visible errors after reloading', async () => {
    const part: ToolUIPart = {
      type: 'tool-save',
      toolCallId: 'failed',
      state: 'output-error',
      input: {},
      errorText: 'Write denied',
    };
    expect(roundTrip(part)).toEqual(part);
    const converted = await modelMessagesWithToolRecovery([
      { id: 'a', role: 'assistant', parts: [roundTrip(part)] },
    ]);
    expect(JSON.stringify(converted)).toContain('Write denied');
    expect(JSON.stringify(converted)).toContain('error-text');
  });
});

it('tells the model that it was cut off, without the thinking of that step', async () => {
  const messages: AtomicUIMessage[] = [
    { id: 'u', role: 'user', parts: [{ type: 'text', text: 'An app' }] },
    {
      id: 'a',
      role: 'assistant',
      metadata: { finishReason: 'length' },
      parts: [
        { type: 'step-start' },
        { type: 'reasoning', text: 'First a table.' },
        {
          type: 'tool-make',
          toolCallId: 'made',
          state: 'output-available',
          input: {},
          output: 'ok',
        },
        { type: 'step-start' },
        { type: 'text', text: '' },
        { type: 'reasoning', text: 'Round and round' },
      ],
    },
  ];
  const sent = await modelMessagesWithToolRecovery(messages);

  expect(sent.map(each => each.role)).toEqual([
    'user',
    'assistant',
    'tool',
    'user',
  ]);
  expect(JSON.stringify(sent)).toContain('First a table.');
  expect(JSON.stringify(sent)).not.toContain('Round and round');
  expect(sent.at(-1)!.content).toContain('was cut off');

  messages[1].metadata = { finishReason: 'stop' };
  expect(await modelMessagesWithToolRecovery(messages)).toHaveLength(3);
});

describe('text-like attachments', () => {
  const csv = 'code,name\nEUR,Euro\nUSD,Dollar\n';
  const user = (part: object) =>
    [{ id: 'u', role: 'user', parts: [part] }] as unknown as AtomicUIMessage[];

  it.each([
    ['text/csv', 'currency.csv'],
    ['', 'currency.csv'],
    ['application/octet-stream', 'currency.csv'],
    ['application/vnd.ms-excel', 'currency.csv'],
    ['application/json', 'x.json'],
    ['application/geo+json', 'x.geojson'],
  ])('sends %s %s as text', async (mediaType, filename) => {
    const url = `data:${mediaType};base64,${btoa(csv)}`;
    const out = await modelMessagesWithToolRecovery(
      user({ type: 'file', mediaType, filename, url }),
    );
    const content = JSON.stringify(out[0].content);

    expect(content).toContain('"type":"text"');
    expect(content).toContain('EUR,Euro');
    expect(content).not.toContain('"type":"file"');
  });

  it('keeps binary files as files', async () => {
    const out = await modelMessagesWithToolRecovery(
      user({
        type: 'file',
        mediaType: 'application/pdf',
        filename: 'a.pdf',
        url: 'data:application/pdf;base64,AAAA',
      }),
    );

    expect(JSON.stringify(out[0].content)).toContain('"type":"file"');
  });
});
