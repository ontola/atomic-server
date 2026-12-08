// @wc-ignore-file
import { errorMessageFromResponse, signRequest, type Store } from '@tomic/lib';

export async function fetchPublicDocument(
  store: Store,
  source: URL,
  isActive: () => boolean = () => true,
) {
  const agent = store.getAgent();
  if (!agent || store.noServer)
    throw new Error('Sign in to a server to import a public document');
  const server = store.getServerUrl();

  const assertCurrent = () => {
    if (
      !isActive() ||
      store.getAgent() !== agent ||
      store.getServerUrl() !== server
    ) {
      throw new Error('This view session is no longer current');
    }
  };

  assertCurrent();
  const url = new URL('/app-public-document', server).href;
  const target = new URL(source.href);
  target.hash = '';
  const payload = JSON.stringify({ url: target.href });
  const headers = await signRequest(
    url,
    agent,
    {},
    { method: 'POST', body: payload },
  );
  assertCurrent();
  const response = await fetch(url, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: payload,
    redirect: 'error',
    signal: AbortSignal.timeout(25_000),
  });
  assertCurrent();

  if (!response.ok) {
    throw new Error(
      errorMessageFromResponse(await response.text(), response.status),
    );
  }

  const result = await response.json();
  assertCurrent();

  if (typeof result?.text !== 'string' || typeof result.url !== 'string') {
    throw new Error('The server did not return a public document');
  }

  return { text: result.text, url: result.url };
}
