import { expect, test } from 'vitest';
import { isTaskActivityKey, makeTaskActivityMessage } from './task-activity.js';
import { JSONADParser } from './parse.js';
import { testStore } from './test-store.js';

test('matches the server vector without revealing a task identifier', () => {
  const key = '2a'.repeat(32);
  const token = 'c-aaaaaaaaaaaaaaaaaaaaaaaaaa';
  expect(isTaskActivityKey(key)).toBe(true);
  expect(makeTaskActivityMessage(key, 'atomic:test', token)).toBe(
    'c-aaaaaaaaaaaaaaaaaaaaaaaaaa.ta1.cb3535db913eef3e90e5e5096352e84084f85482f45e794e7d285b3fc02a715d',
  );
  expect(makeTaskActivityMessage(key, 'did:ad:test', token)).toBe(
    'c-aaaaaaaaaaaaaaaaaaaaaaaaaa.ta1.1b7d9e9b0aec96021eb29576f60a53bdae85bceb0cff962afa57cce9911ea903',
  );
  expect(makeTaskActivityMessage(key, 'did:ad:other', token)).not.toBe(
    makeTaskActivityMessage(key, 'did:ad:test', token),
  );
});

test('only links edits in the chosen drive while opted in, under either scheme', async () => {
  const { store } = await testStore();
  const parser = new JSONADParser();
  const key = '2a'.repeat(32);
  const token = 'c-aaaaaaaaaaaaaaaaaaaaaaaaaa';
  const target = (subject: string, drive = 'did:ad:drive') =>
    parser.parse(
      { '@id': subject, 'https://atomicdata.dev/properties/drive': drive },
      subject,
    )[0];
  const item = target('atomic:test');
  expect(store.taskWorkMessage(item, token)).toBe(token);
  store.startTaskWork('atomic:task', 'atomic:drive', key);

  for (const resource of [item, target('did:ad:test', 'atomic:drive')]) {
    expect(store.taskWorkMessage(resource, token)).toBe(
      makeTaskActivityMessage(key, resource.subject, token),
    );
  }

  expect(
    store.taskWorkMessage(target('atomic:test', 'atomic:other'), token),
  ).toBe(token);
  expect(store.taskWorkMessage(target('atomic:test?query'), token)).toBe(token);
  expect(store.taskWorkMessage(target('atomic:test#fragment'), token)).toBe(
    token,
  );
  store.stopTaskWork();
  expect(store.taskWorkMessage(item, token)).toBe(token);
});
