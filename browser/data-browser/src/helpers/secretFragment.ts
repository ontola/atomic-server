// @wc-ignore-file
// The `#secret=` the account portal hands over after a secret sign-up. It is
// an agent secret, so it must be out of the address bar before anything that
// records URLs starts (error reporting, history listeners): the app entry
// calls `captureSecretFragment()` first thing, and the welcome flow picks the
// value up later with `takeSecretFragment()`.

let captured: string | undefined;

function readAndClear(): string | undefined {
  if (typeof window === 'undefined') return undefined;

  const hash = window.location.hash;

  if (!hash.includes('secret=')) return undefined;

  const params = new URLSearchParams(hash.slice(1));
  const secret = params.get('secret') ?? undefined;

  if (secret === undefined) return undefined;

  params.delete('secret');

  const rest = params.toString();

  window.history.replaceState(
    window.history.state,
    '',
    window.location.pathname +
      window.location.search +
      (rest ? `#${rest}` : ''),
  );

  return secret || undefined;
}

/**
 * Move a `#secret=` out of the URL into memory. Call before `initSentry()`.
 * Safe to call more than once; a later call only replaces the held value when
 * the URL carries a new one.
 */
export function captureSecretFragment(): void {
  const secret = readAndClear();

  if (secret) captured = secret;
}

/** The handed-over secret, once. Also clears one still in the URL. */
export function takeSecretFragment(): string | undefined {
  captureSecretFragment();

  const secret = captured;
  captured = undefined;

  return secret;
}
