import { afterEach, expect, it, vi } from 'vitest';
import type { NativeChannel } from '@tomic/lib';
import { livekitToken, setActionsHost } from './hostActions';

const answers = (answer: () => Promise<unknown>) =>
  setActionsHost({ call: vi.fn(answer) } as unknown as NativeChannel);

afterEach(() => setActionsHost(undefined));

it('passes on a grant, and whether it is the only way', async () => {
  answers(async () => ({ url: 'wss://lk', token: 't', hosted: true }));
  expect(await livekitToken('room', 'me')).toEqual({
    url: 'wss://lk',
    token: 't',
    hosted: true,
  });
  answers(async () => null);
  expect(await livekitToken('room', 'me')).toBeNull();
});

it.each([
  ['account', async () => ({ refused: 'account' })],
  ['refused', async () => ({ refused: 'refused' })],
  ['later', async () => ({ refused: 'something new' })],
  ['later', async () => Promise.reject(new Error('no answer'))],
])('there is no call: %s', async (reason, answer) => {
  answers(answer);
  await expect(livekitToken('room', 'me')).rejects.toMatchObject({ reason });
});
