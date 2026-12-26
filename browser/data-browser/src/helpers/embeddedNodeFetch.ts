// @wc-ignore-file
import { probeServer } from './probeServer';

/** Without a connection the node first waits ten seconds for the Iroh relay,
 *  and only then listens. */
const START_LIMIT_MS = 20_000;

/**
 * Tauri starts the WebView while the node is still opening its database.
 * Keep early loopback GETs pending until HTTP is listening. Letting even one
 * rejected fetch reach Client would pause the entire origin for 30 seconds.
 * Warm starts and cloud requests never wait for a probe.
 */
export function embeddedNodeFetch(origin: string): typeof fetch {
  const deadline = Date.now() + START_LIMIT_MS;
  let listening = false;
  let pending: Promise<void> | undefined;

  async function waitForNode(failure: unknown) {
    for (
      let delay = 75;
      Date.now() < deadline;
      delay = Math.min(delay * 2, 500)
    ) {
      await new Promise(resolve => setTimeout(resolve, delay));
      if (listening) return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;

      const result = await probeServer(origin, Math.min(remaining, 750));

      if (result === 'node') {
        listening = true;

        return;
      }

      if (result === 'not-node') break;
    }

    throw failure;
  }

  return async (input, init) => {
    if (listening || Date.now() >= deadline) return fetch(input, init);

    const request = input instanceof Request ? input : undefined;
    const method = init?.method ?? request?.method ?? 'GET';
    const signal = init?.signal ?? request?.signal;
    if (
      method !== 'GET' ||
      signal?.aborted ||
      !(request?.url ?? String(input)).startsWith(origin + '/')
    )
      return fetch(input, init);

    // All cold reads share one probe. Never replay a write or an aborted
    // request. Any HTTP response, including a real 401 or 404, is final.
    if (!pending) {
      try {
        const response = await fetch(input, init);
        listening = true;

        return response;
      } catch (error) {
        if (signal?.aborted) throw error;
        if (!listening) pending ??= waitForNode(error);
      }
    }

    await pending;
    signal?.throwIfAborted();

    return fetch(input, init);
  };
}
