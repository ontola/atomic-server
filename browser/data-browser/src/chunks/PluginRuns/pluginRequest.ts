import {
  errorMessageFromResponse,
  signRequest,
  type Agent,
  type Store,
} from '@tomic/react';

export function pluginUrl(endpoint: string, drive: string, plugin: string) {
  return `${endpoint}?drive=${encodeURIComponent(drive)}&plugin=${encodeURIComponent(plugin)}`;
}

type PluginRequest =
  | { method: 'GET' | 'DELETE' }
  | { method: 'POST'; body: string };

/** A POST signs the exact method and body sent. Bodyless requests sign the URL. */
export async function fetchPlugin(
  agent: Agent,
  url: string,
  init: PluginRequest,
) {
  const headers = await signRequest(
    url,
    agent,
    {},
    init.method === 'POST' ? init : undefined,
  );

  return fetch(url, {
    ...init,
    headers: { ...headers, 'Content-Type': 'application/json' },
  });
}

/** How `CODE_CHANGED` in `plugin_schedule.rs` starts. */
const REFUSED = 'The code of this plugin changed';

/** What went wrong besides new code, which the page shows in its own way. */
export function otherError(info: {
  lastError: string | null;
  codeChanged: boolean;
}): string | null {
  return info.codeChanged && info.lastError?.startsWith(REFUSED)
    ? null
    : info.lastError;
}

/** Schedule and secret panels handle errors as values, outside React's render path. */
export async function requestPlugin<T>(
  store: Store,
  url: string,
  init: PluginRequest = { method: 'GET' },
): Promise<{ ok: true; body: T } | { ok: false; error: string }> {
  const agent = store.getAgent();

  if (!agent) return { ok: false, error: 'Not signed in' };

  try {
    const response = await fetchPlugin(agent, url, init);

    if (!response.ok) {
      return {
        ok: false,
        error: errorMessageFromResponse(await response.text(), response.status),
      };
    }

    return { ok: true, body: await response.json() };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}
