// @wc-ignore-file
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  cancelPasskeyPrompt,
  currentPasskeyPrompt,
  PasskeyPromptEndedError,
  promptForPasskey,
  WEBAUTHN_TIMEOUT_MS,
} from './passkeyPrompt';

const get = vi.fn();
const create = vi.fn();
const never = () => new Promise(() => {});

beforeEach(() => {
  vi.useFakeTimers();
  get.mockReset().mockImplementation(never);
  create.mockReset().mockImplementation(never);
  vi.stubGlobal('navigator', { credentials: { get, create } });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('ends at its own deadline when the browser never answers or aborts', async () => {
  const attempt = promptForPasskey('get', {}).catch(error => error);
  const { signal } = get.mock.calls[0][0];

  await vi.advanceTimersByTimeAsync(WEBAUTHN_TIMEOUT_MS - 1);
  expect(signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);

  expect(await attempt).toBeInstanceOf(PasskeyPromptEndedError);
  expect(signal.aborted).toBe(true);
  expect(currentPasskeyPrompt()).toBeUndefined();
});

it.each(['get', 'create'] as const)(
  'lets the person end a %s prompt at once',
  async kind => {
    const attempt = promptForPasskey(kind, {}).catch(error => error);
    cancelPasskeyPrompt();

    expect(await attempt).toBeInstanceOf(PasskeyPromptEndedError);
    // Nothing is waiting any more: a later press does nothing.
    expect(() => cancelPasskeyPrompt()).not.toThrow();
    expect(vi.getTimerCount()).toBe(0);
  },
);

it('reports giving up, not the abort error of a browser that does listen', async () => {
  get.mockImplementation(
    ({ signal }: CredentialRequestOptions) =>
      new Promise((_, reject) =>
        signal!.addEventListener('abort', () => reject(signal!.reason)),
      ),
  );
  const attempt = promptForPasskey('get', {}).catch(error => error);
  cancelPasskeyPrompt();

  expect(await attempt).toBeInstanceOf(PasskeyPromptEndedError);
});

it('passes on what the browser answers', async () => {
  const credential = { id: 'one' };
  get.mockResolvedValueOnce(credential);
  expect(await promptForPasskey('get', {})).toBe(credential);

  get.mockRejectedValueOnce(new DOMException('No', 'NotAllowedError'));
  await expect(promptForPasskey('get', {})).rejects.toThrow('No');
  expect(currentPasskeyPrompt()).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
});
