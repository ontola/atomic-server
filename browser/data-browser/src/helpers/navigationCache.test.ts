// @wc-ignore-file
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isShellNavigation, shellResponsesOnly } from '../../navigationCache';

const ORIGIN = 'https://app.example';

/**
 * The functions as the service worker gets them: rebuilt from their source
 * text, so a reference to anything outside the function fails here too.
 */
function asWritten<T>(fn: T): T {
  return new Function(`return (${String(fn)});`)() as T;
}

const matches = (href: string, mode = 'navigate') => {
  const url = new URL(href, ORIGIN);

  return asWritten(isShellNavigation)({
    request: { mode },
    url,
    sameOrigin: url.origin === ORIGIN,
  });
};

const kept = async (headers: Record<string, string>, status = 200) =>
  (await asWritten(shellResponsesOnly.cacheWillUpdate)({
    response: new Response('x', { status, headers }),
  })) !== null;

describe('navigation caching in the service worker', () => {
  beforeEach(() => {
    vi.stubGlobal('self', { location: { origin: ORIGIN } });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps the app shell routes', () => {
    expect(matches('/')).toBe(true);
    expect(matches('/app')).toBe(true);
    expect(matches('/app/show?subject=did:ad:abc')).toBe(true);
    expect(matches('/app/settings?section=sync')).toBe(true);
    expect(matches('/app/welcome/')).toBe(true);
  });

  it('keeps nothing that is not a navigation to this origin', () => {
    expect(matches('/app/show', 'cors')).toBe(false);
    expect(matches('https://other.example/app/show')).toBe(false);
  });

  it('keeps no export, download or other server path', () => {
    expect(matches('/export?subject=did:ad:abc&format=csv')).toBe(false);
    expect(matches('/download/files/report.pdf')).toBe(false);
    expect(matches('/app/export')).toBe(false);
    expect(matches('/some-resource')).toBe(false);
    expect(matches('/application')).toBe(false);
  });

  it('keeps no invite page and no URL with a token in its query', () => {
    expect(matches('/app/invite?drive=did:ad:abc')).toBe(false);
    expect(matches('/app/invite/abc')).toBe(false);

    for (const name of [
      'token',
      'invite',
      'secret',
      'code',
      'handoff',
      'key',
      'app_key',
      'Token',
    ]) {
      expect(matches(`/app/welcome?${name}=abc123`)).toBe(false);
    }
  });

  it('keeps a response only when it is the HTML shell', async () => {
    expect(await kept({ 'content-type': 'text/html; charset=utf-8' })).toBe(
      true,
    );
    expect(
      await kept({
        'content-type': 'text/html',
        'content-disposition': 'attachment; filename="export.html"',
      }),
    ).toBe(false);
    expect(await kept({ 'content-type': 'application/json' })).toBe(false);
    expect(await kept({ 'content-type': 'text/html' }, 404)).toBe(false);
  });
});
