import { describe, expect, it } from 'vitest';
import {
  appendTransientContextToLastUser,
  buildIndexingWarningContext,
  formatQuotes,
} from './useProcessMessagesHelpers';
import type { AIQuoteMessageContext, AtomicUIMessage } from './types';

const message = (
  id: string,
  role: AtomicUIMessage['role'],
  text: string,
): AtomicUIMessage => ({
  id,
  role,
  parts: [{ type: 'text', text }],
});

it('gives the model each quote with the document it is from', () => {
  const subject = 'did:ad:doc';
  const context = formatQuotes([
    { type: 'atomic-resource', id: 'r', subject },
    { type: 'quote', id: 'a', subject, text: 'First\nline' },
    { type: 'quote', id: 'b', subject, text: 'Second' },
  ]);

  expect(context).toBe(
    `\n<quote provided-by="user" from="${subject}">\nFirst\nline\n</quote>` +
      `\n<quote provided-by="user" from="${subject}">\nSecond\n</quote>`,
  );
  expect(formatQuotes([])).toBe('');

  const long = { type: 'quote', id: 'c', subject, text: 'a'.repeat(100_000) };
  expect(formatQuotes([long as AIQuoteMessageContext]).length).toBeLessThan(
    10_000,
  );
});

describe('appendTransientContextToLastUser', () => {
  it('appends indexing context to the last user message', () => {
    const messages = [
      message('1', 'user', 'First'),
      message('2', 'assistant', 'Reply'),
      message('3', 'user', 'Second'),
    ];

    const result = appendTransientContextToLastUser(
      messages,
      buildIndexingWarningContext(),
    );

    expect(result[0].parts).toHaveLength(1);
    expect(result[2].parts).toHaveLength(2);
    expect(result[2].parts[1]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('semantic_search can return incomplete'),
    });
  });

  it('does not change messages when there is no transient context', () => {
    const messages = [message('1', 'user', 'Hello')];

    expect(appendTransientContextToLastUser(messages, '')).toBe(messages);
  });
});
