import { expect, test } from 'vitest';
import { isTaskActivityKey, makeTaskActivityMessage } from './task-activity.js';

test('matches the server vector without revealing a task identifier', () => {
  const key = '2a'.repeat(32);
  const token = 'c-aaaaaaaaaaaaaaaaaaaaaaaaaa';
  expect(isTaskActivityKey(key)).toBe(true);
  expect(makeTaskActivityMessage(key, 'did:ad:test', token)).toBe(
    'c-aaaaaaaaaaaaaaaaaaaaaaaaaa.ta1.1b7d9e9b0aec96021eb29576f60a53bdae85bceb0cff962afa57cce9911ea903',
  );
  expect(makeTaskActivityMessage(key, 'did:ad:other', token)).not.toBe(
    makeTaskActivityMessage(key, 'did:ad:test', token),
  );
});
