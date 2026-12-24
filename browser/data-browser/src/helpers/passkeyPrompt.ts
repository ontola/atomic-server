/** Bounds the browser's passkey prompt: long enough to find and unlock the
 * phone. The WebAuthn `timeout` option alone is not enough, see below. */
export const WEBAUTHN_TIMEOUT_MS = 60_000;

/** The prompt was given up on: by the deadline, or by the person. Callers
 * must not answer it with another prompt. */
export class PasskeyPromptEndedError extends Error {
  constructor() {
    super('Your browser never showed the passkey prompt. Try another way.');
    this.name = /* @wc-ignore */ 'PasskeyPromptEndedError';
  }
}

export type PasskeyPrompt = { end: () => void };

/** The prompt that is waiting for an answer, if one is. */
let current: PasskeyPrompt | undefined;
const listeners = new Set<() => void>();

function setCurrent(prompt: PasskeyPrompt | undefined) {
  current = prompt;
  listeners.forEach(listener => listener());
}

export const currentPasskeyPrompt = () => current;

export function subscribePasskeyPrompt(listener: () => void) {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
}

/** The person's way out of a prompt that never shows. */
export function cancelPasskeyPrompt() {
  current?.end();
}

/**
 * Ask the browser for a passkey, with a deadline of our own.
 *
 * A browser can take the call and never show a prompt, never settle and
 * ignore `timeout`: GeckoView inside another app does, while looking exactly
 * like Firefox. So this settles by itself, whether or not the browser
 * listens to the abort signal.
 */
export async function promptForPasskey(
  ...[kind, options]:
    | ['get', CredentialRequestOptions]
    | ['create', CredentialCreationOptions]
): Promise<PublicKeyCredential | null> {
  const controller = new AbortController();
  let prompt: PasskeyPrompt | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const ended = new Promise<never>((_, reject) => {
    prompt = {
      end: () => {
        // Rejected first, so this is the error and not the browser's.
        reject(new PasskeyPromptEndedError());
        controller.abort();
      },
    };
    timer = setTimeout(prompt.end, WEBAUTHN_TIMEOUT_MS);
  });
  setCurrent(prompt);

  try {
    const { signal } = controller;
    const answer =
      kind === 'get'
        ? navigator.credentials.get({ ...options, signal })
        : navigator.credentials.create({ ...options, signal });

    return (await Promise.race([answer, ended])) as PublicKeyCredential | null;
  } finally {
    clearTimeout(timer);

    if (current === prompt) setCurrent(undefined);
  }
}
